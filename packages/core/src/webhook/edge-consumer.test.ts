import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { EdgeWebhookEnvelope } from '@powerstation/shared';
import { openHubDatabase, RawEventsDao, runMigrations } from '../db/index.js';
import { EdgeWebhookConsumer, isWithinReplayWindow } from './edge-consumer.js';
import { WebhookSourceLoader } from './source-loader.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T3.4 webhook-consumer Pull+ACK & sources/*.yaml hot reload', () => {
  it('pulls and ACKs 5 offline backlog envelopes, skips duplicate dedup_key idempotently, and checks replay window against edge receivedAtMs', async () => {
    const dir = createTempDir('ps-edge-consumer-');
    const db = openHubDatabase(path.join(dir, 'hub.db'));
    runMigrations(db);
    const rawEventsDao = new RawEventsDao(db);

    const twoHoursAgo = Date.now() - 2 * 3600 * 1000;
    // Event timestamp was 10s before edge received it 2 hours ago -> still valid!
    expect(isWithinReplayWindow(twoHoursAgo - 10_000, twoHoursAgo, 300)).toBe(true);
    // Event timestamp 10min off from edge receive time -> rejected!
    expect(isWithinReplayWindow(twoHoursAgo - 600_000, twoHoursAgo, 300)).toBe(false);

    const queue: EdgeWebhookEnvelope[] = Array.from({ length: 5 }, (_, i) => ({
      envelopeId: `env-${i + 1}`,
      source: 'github',
      receivedAtMs: twoHoursAgo + i * 1000,
      headers: { 'x-github-event': 'issues', 'x-github-delivery': `del-${i + 1}` },
      rawBody: JSON.stringify({ action: 'opened', issue: { number: i + 1 } }),
      pathTokenVerified: true,
    }));

    // Add a duplicate delivery with a different envelopeId
    queue.push({
      envelopeId: 'env-dup',
      source: 'github',
      receivedAtMs: twoHoursAgo + 9000,
      headers: { 'x-github-event': 'issues', 'x-github-delivery': 'del-1' },
      rawBody: JSON.stringify({ action: 'opened', issue: { number: 1 } }),
      pathTokenVerified: true,
    });

    const ackedByWorker: string[] = [];
    const mockFetch: typeof fetch = async (url, init) => {
      const target = String(url);
      if (target.endsWith('/internal/pull')) {
        return new Response(JSON.stringify({ ok: true, envelopes: [...queue] }), { status: 200 });
      }
      if (target.endsWith('/internal/ack')) {
        const body = JSON.parse(String(init?.body)) as { envelopeIds: string[] };
        ackedByWorker.push(...body.envelopeIds);
        return new Response(JSON.stringify({ ok: true, ackedCount: body.envelopeIds.length }), {
          status: 200,
        });
      }
      return new Response('not found', { status: 404 });
    };

    const delivered: string[] = [];
    const consumer = new EdgeWebhookConsumer({
      edgeBaseUrl: 'https://edge.example.com',
      relaySecret: 'secret-1',
      rawEventsDao,
      fetchImpl: mockFetch,
      onEnvelope: (_env, eventId) => {
        delivered.push(eventId);
      },
    });

    const res = await consumer.pullOnce();
    expect(res.pulled).toBe(6);
    expect(res.inserted).toBe(5);
    expect(res.skippedDuplicates).toBe(1);
    expect(res.acked).toBe(6);
    expect(res.failedPersist).toBe(0);
    expect(delivered).toHaveLength(5);
    expect(ackedByWorker).toHaveLength(6);

    db.close();
  });

  it('never ACKs envelopes when SQLite persistence fails', async () => {
    const failingDao = {
      insertIdempotent: () => {
        throw new Error('SQLITE_BUSY simulated');
      },
    } as unknown as RawEventsDao;

    let ackCalled = false;
    const mockFetch: typeof fetch = async (url) => {
      if (String(url).endsWith('/internal/pull')) {
        return new Response(
          JSON.stringify({
            ok: true,
            envelopes: [
              {
                envelopeId: 'env-fail-1',
                source: 'github',
                receivedAtMs: Date.now(),
                headers: {},
                rawBody: '{}',
                pathTokenVerified: true,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (String(url).endsWith('/internal/ack')) {
        ackCalled = true;
      }
      return new Response(JSON.stringify({ ok: true, ackedCount: 0 }), { status: 200 });
    };

    const consumer = new EdgeWebhookConsumer({
      edgeBaseUrl: 'https://edge.example.com',
      relaySecret: 'secret-1',
      rawEventsDao: failingDao,
      fetchImpl: mockFetch,
    });

    const res = await consumer.pullOnce();
    expect(res.failedPersist).toBe(1);
    expect(res.acked).toBe(0);
    expect(ackCalled).toBe(false);
  });

  it('retains previous valid source YAML config when file becomes corrupted on hot reload', () => {
    const dir = createTempDir('ps-sources-dir-');
    const file = path.join(dir, 'github.yaml');
    fs.writeFileSync(
      file,
      `source: github\nenabled: true\nauth:\n  type: hmac_sha256\n  headerName: x-hub-signature-256\n`,
      'utf8',
    );

    const loader = new WebhookSourceLoader(dir);
    const first = loader.reloadAll();
    expect(first.loaded).toBe(1);
    expect(first.errors).toHaveLength(0);
    expect(loader.get('github')?.auth.type).toBe('hmac_sha256');

    // Corrupt YAML
    fs.writeFileSync(file, `source: ""\nauth:\n  type: invalid_mode\n`, 'utf8');
    const second = loader.reloadAll();
    expect(second.errors).toHaveLength(1);
    // Previous valid config must still be active
    expect(loader.get('github')?.auth.type).toBe('hmac_sha256');
  });
});
