import { describe, expect, it } from 'vitest';
import {
  handleEdgeRequest,
  InMemoryD1Database,
  MAX_WEBHOOK_BODY_BYTES,
  type EdgeWorkerEnv,
} from './index.js';

function createTestEnv(): { env: EdgeWorkerEnv; db: InMemoryD1Database } {
  const db = new InMemoryD1Database();
  const env: EdgeWorkerEnv = {
    EDGE_BUFFER_DB: db,
    RELAY_SECRET: 'relay-super-secret-01',
    WEBHOOK_PATH_TOKENS: JSON.stringify({
      github: 'gh-path-tok-123',
      teambition: 'tb-path-tok-456',
    }),
  };
  return { env, db };
}

describe('T3.1 @powerstation/cf-edge Worker + D1 buffer', () => {
  it('accepts valid webhook (202), pulls in FIFO order, and idempotently ACKs', async () => {
    const { env, db } = createTestEnv();

    const r1 = await handleEdgeRequest(
      new Request('https://edge.example.com/hooks/github/gh-path-tok-123', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-github-event': 'pull_request',
          'cf-connecting-ip': '203.0.113.10',
        },
        body: JSON.stringify({ action: 'opened', number: 42 }),
      }),
      env,
    );
    expect(r1.status).toBe(202);
    const body1 = (await r1.json()) as { ok: boolean; envelopeId: string; receivedAtMs: number };
    expect(body1.ok).toBe(true);
    expect(body1.envelopeId).toBeTruthy();
    expect(db.size).toBe(1);

    const r2 = await handleEdgeRequest(
      new Request('https://edge.example.com/hooks/teambition/tb-path-tok-456', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ event: 'task.update' }),
      }),
      env,
    );
    expect(r2.status).toBe(202);
    expect(db.size).toBe(2);

    // Pull batch
    const pullRes = await handleEdgeRequest(
      new Request('https://edge.example.com/internal/pull', {
        method: 'POST',
        headers: { 'x-relay-secret': 'relay-super-secret-01', 'content-type': 'application/json' },
        body: JSON.stringify({ limit: 10 }),
      }),
      env,
    );
    expect(pullRes.status).toBe(200);
    const pulled = (await pullRes.json()) as {
      ok: boolean;
      envelopes: Array<{ envelopeId: string; source: string; rawBody: string; remoteIp?: string }>;
    };
    expect(pulled.ok).toBe(true);
    expect(pulled.envelopes).toHaveLength(2);
    expect(pulled.envelopes[0]?.source).toBe('github');
    expect(pulled.envelopes[0]?.remoteIp).toBe('203.0.113.10');
    expect(pulled.envelopes[1]?.source).toBe('teambition');

    // ACK first envelope
    const ackRes = await handleEdgeRequest(
      new Request('https://edge.example.com/internal/ack', {
        method: 'POST',
        headers: { 'x-relay-secret': 'relay-super-secret-01', 'content-type': 'application/json' },
        body: JSON.stringify({ envelopeIds: [body1.envelopeId] }),
      }),
      env,
    );
    expect(ackRes.status).toBe(200);
    const ackBody = (await ackRes.json()) as { ok: boolean; ackedCount: number };
    expect(ackBody.ackedCount).toBe(1);
    expect(db.size).toBe(1);

    // Idempotent second ACK returns 0 changes
    const ackAgain = await handleEdgeRequest(
      new Request('https://edge.example.com/internal/ack', {
        method: 'POST',
        headers: { 'x-relay-secret': 'relay-super-secret-01', 'content-type': 'application/json' },
        body: JSON.stringify({ envelopeIds: [body1.envelopeId] }),
      }),
      env,
    );
    expect(ackAgain.status).toBe(200);
    expect(((await ackAgain.json()) as { ackedCount: number }).ackedCount).toBe(0);
  });

  it('rejects >1MB payloads with 413 and invalid path tokens / relay secrets with 401', async () => {
    const { env } = createTestEnv();

    const oversized = 'x'.repeat(MAX_WEBHOOK_BODY_BYTES + 1);
    const r413 = await handleEdgeRequest(
      new Request('https://edge.example.com/hooks/github/gh-path-tok-123', {
        method: 'POST',
        body: oversized,
      }),
      env,
    );
    expect(r413.status).toBe(413);

    const badToken = await handleEdgeRequest(
      new Request('https://edge.example.com/hooks/github/wrong-token', {
        method: 'POST',
        body: '{}',
      }),
      env,
    );
    expect(badToken.status).toBe(401);

    const badRelayPull = await handleEdgeRequest(
      new Request('https://edge.example.com/internal/pull', {
        method: 'POST',
        headers: { 'x-relay-secret': 'wrong-secret' },
      }),
      env,
    );
    expect(badRelayPull.status).toBe(401);

    const badRelayAck = await handleEdgeRequest(
      new Request('https://edge.example.com/internal/ack', {
        method: 'POST',
        headers: { 'x-relay-secret': 'wrong-secret' },
        body: JSON.stringify({ envelopeIds: ['id-1'] }),
      }),
      env,
    );
    expect(badRelayAck.status).toBe(401);

    const notFound = await handleEdgeRequest(
      new Request('https://edge.example.com/unknown', { method: 'POST' }),
      env,
    );
    expect(notFound.status).toBe(404);
  });
});
