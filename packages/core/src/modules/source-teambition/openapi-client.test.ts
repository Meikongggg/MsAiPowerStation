import { describe, expect, it } from 'vitest';
import { TeambitionAntiLoopGuard } from './anti-loop.js';
import { formatModeBCommentDraft, parseTeambitionModeBMessage } from './mode-b-parser.js';
import { TeambitionOpenApiClient } from './openapi-client.js';

describe('T3.8 Teambition OpenAPI v3 idempotent client & Mode B parser', () => {
  it('signs HS256 JWT, refreshes 5min before expiry, retries 429/5xx, and deduplicates writes within 10min', async () => {
    let fakeNow = 1_700_000_000_000;
    let apiCalls = 0;
    const antiLoop = new TeambitionAntiLoopGuard();

    const mockFetch: typeof fetch = async (_url, init) => {
      apiCalls += 1;
      // First call returns 429 to verify backoff retry
      if (apiCalls === 1) {
        return new Response('rate limited', { status: 429 });
      }
      const headers = init?.headers as Record<string, string>;
      expect(headers['x-tenant-id']).toBe('org-1');
      expect(headers['x-tenant-type']).toBe('organization');
      expect(headers['x-operator-id']).toBe('op-1');
      return new Response(JSON.stringify({ result: { id: 'c-1' } }), { status: 200 });
    };

    const client = new TeambitionOpenApiClient({
      appId: 'app-1',
      appSecret: 'secret-1',
      tenantId: 'org-1',
      operatorId: 'op-1',
      fetchImpl: mockFetch,
      antiLoop,
      nowFn: () => fakeNow,
      sleepFn: async () => {},
    });

    const jwt1 = client.getAuthToken();
    expect(jwt1.split('.')).toHaveLength(3);
    // Within 55min -> reuses cached JWT
    fakeNow += 30 * 60_000;
    expect(client.getAuthToken()).toBe(jwt1);
    // Past 56min (within 5min of 60min expiry) -> auto-refreshes JWT
    fakeNow += 26 * 60_000;
    const jwt2 = client.getAuthToken();
    expect(jwt2).not.toBe(jwt1);

    // First comment write retries 429 -> succeeds on 2nd HTTP call
    const w1 = await client.addTaskComment('task-42', '已定位根因');
    expect(w1.deduplicated).toBe(false);
    expect(apiCalls).toBe(2);

    // Same comment within 10min -> deduplicated locally (zero extra HTTP calls)
    const w2 = await client.addTaskComment('task-42', '已定位根因');
    expect(w2.deduplicated).toBe(true);
    expect(apiCalls).toBe(2);

    // Recorded in antiLoop guard
    expect(antiLoop.isSelfEcho('task-42', '已定位根因\n\n— 🤖 Agent Hub', fakeNow)).toBe(true);
  });

  it('parses forwarded Teambition links and formats copyable comment drafts in Mode B without credentials', () => {
    const msg =
      '【支付回调超时】请帮忙看下这个 Teambition 任务：https://www.teambition.com/project/65f1a2b3c4d5e6f708091011/tasks/scrum/123/task/65f1a2b3c4d5e6f708099999';
    const ctx = parseTeambitionModeBMessage(msg);
    expect(ctx.detected).toBe(true);
    expect(ctx.projectId).toBe('65f1a2b3c4d5e6f708091011');
    expect(ctx.taskId).toBe('65f1a2b3c4d5e6f708099999');
    expect(ctx.titleHint).toBe('支付回调超时');

    const draft = formatModeBCommentDraft({
      ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
      summary: 'Redis 连接池耗尽',
      rootCause: '未释放连接',
      suggestedFix: '补齐 finally 释放并调大 maxConnections',
    });
    expect(draft).toContain('65f1a2b3c4d5e6f708099999');
    expect(draft).toContain('— 🤖 Agent Hub');
  });
});
