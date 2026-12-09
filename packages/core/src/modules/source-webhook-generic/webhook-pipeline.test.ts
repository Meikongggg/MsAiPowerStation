import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { EdgeWebhookEnvelope } from '@powerstation/shared';
import { openHubDatabase, RawEventsDao, runMigrations } from '../../db/index.js';
import { WebhookSourceConfigSchema } from '../../webhook/source-loader.js';
import { GenericWebhookPipeline, TokenBucketRateLimiter } from './pipeline.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T3.5 source-webhook-generic 5-stage pipeline', () => {
  it('runs HMAC auth, prefilter, SQLite dedup, and rate-limit storm breaker with single alert', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-wh-pipe-'));
    tempDirs.push(dir);
    const db = openHubDatabase(path.join(dir, 'hub.db'));
    runMigrations(db);
    const rawEventsDao = new RawEventsDao(db);

    const secret = 'my-hmac-secret';
    const config = WebhookSourceConfigSchema.parse({
      source: 'custom',
      auth: { type: 'hmac_sha256', headerName: 'x-sig', signaturePrefix: 'sha256=' },
      prefilter: { ignoreActions: ['labeled'], ignoreActors: ['noisy-bot'] },
      rateLimit: { capacity: 1, refillPerSec: 0.01, stormAlertCooldownSec: 300 },
    });

    const limiter = new TokenBucketRateLimiter(1, 0.001, 300_000);
    const pipeline = new GenericWebhookPipeline({
      config,
      secret,
      rawEventsDao,
      rateLimiter: limiter,
    });

    const makeEnv = (id: string, bodyObj: Record<string, unknown>, sigOverride?: string): EdgeWebhookEnvelope => {
      const rawBody = JSON.stringify(bodyObj);
      const sig =
        sigOverride ??
        `sha256=${crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`;
      return {
        envelopeId: id,
        source: 'custom',
        receivedAtMs: Date.now(),
        headers: { 'x-sig': sig, 'x-request-id': `req-${id}` },
        rawBody,
        pathTokenVerified: true,
      };
    };

    // 1. Bad signature -> FAILED
    const badSig = pipeline.run(makeEnv('1', { action: 'opened' }, 'sha256=deadbeef'));
    expect(badSig.drop).toBe(true);
    expect(badSig.finalStage).toBe('FAILED');

    // 2. Ignored action -> PREFILTERED
    const ignored = pipeline.run(makeEnv('2', { action: 'labeled' }));
    expect(ignored.drop).toBe(true);
    expect(ignored.finalStage).toBe('PREFILTERED');
    expect(ignored.dropReason).toContain('PREFILTER_ACTION');

    // 3. First valid event -> passes all 5 stages and persists in raw_events
    const ok1 = pipeline.run(makeEnv('3', { action: 'opened', title: 'Fix bug' }));
    expect(ok1.drop).toBe(false);
    expect(ok1.stages).toHaveLength(5);
    expect(ok1.stages.every((s) => s.passed)).toBe(true);

    // 4. Second event exceeds bucket -> rate limited + emits single storm alert
    const storm1 = pipeline.run(makeEnv('4', { action: 'opened', title: 'Storm 1' }));
    expect(storm1.drop).toBe(true);
    expect(storm1.dropReason).toBe('RATE_LIMIT_STORM_BREAKER');
    expect(storm1.stormAlert).toBe(true);

    // 5. Third event in cooldown -> rate limited + storm alert suppressed
    const storm2 = pipeline.run(makeEnv('5', { action: 'opened', title: 'Storm 2' }));
    expect(storm2.drop).toBe(true);
    expect(storm2.stormAlert).toBe(false);

    db.close();
  });
});
