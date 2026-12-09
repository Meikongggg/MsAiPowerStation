import { describe, expect, it } from 'vitest';
import { DingTalkConfigSchema, type ApprovalRequest } from '@powerstation/shared';
import { DingTalkCardRenderer } from './card-renderer.js';
import { parseFallbackApprovalReply } from './markdown-fallback.js';
import { DingTalkOpenApiClient, serializeCardParams } from './openapi-client.js';
import { MAX_DINGTALK_CARD_BYTES, truncateCardMarkdown } from './stream-throttler.js';

interface RecordedCall {
  method: string;
  url: string;
  body: Record<string, unknown>;
}

function createMockFetch(handler?: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: RecordedCall[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ method: init?.method ?? 'GET', url, body });

    if (url.endsWith('/v1.0/oauth2/accessToken')) {
      return new Response(JSON.stringify({ accessToken: 'tok_mock', expireIn: 7200 }), { status: 200 });
    }
    if (handler) return handler(url, init ?? {});
    return new Response(JSON.stringify({ processQueryKey: 'pqk_1' }), { status: 200 });
  };
  return { fetchFn, calls };
}

describe('T1.6 DingTalk OpenAPI, serial queue, stream batching & Markdown fallback', () => {
  it('serializes cardParamMap to strings and caches accessToken via singleflight', async () => {
    expect(serializeCardParams({ ok: true, count: 3, list: ['a'], empty: null })).toEqual({
      ok: 'true',
      count: '3',
      list: '["a"]',
      empty: '',
    });

    const { fetchFn, calls } = createMockFetch();
    const client = new DingTalkOpenApiClient({
      appKey: 'ak',
      appSecret: 'as',
      robotCode: 'rc',
      fetchFn,
    });

    // 5 concurrent token fetches must trigger only 1 HTTP call
    const tokens = await Promise.all([
      client.getAccessToken(),
      client.getAccessToken(),
      client.getAccessToken(),
      client.getAccessToken(),
      client.getAccessToken(),
    ]);
    expect(tokens.every((t) => t === 'tok_mock')).toBe(true);
    expect(calls.filter((c) => c.url.endsWith('/v1.0/oauth2/accessToken'))).toHaveLength(1);
  });

  it('batches streaming frames, truncates >2.8KB content, and strictly sends isFinalize before terminal instances', async () => {
    const { fetchFn, calls } = createMockFetch();
    const client = new DingTalkOpenApiClient({
      appKey: 'ak',
      appSecret: 'as',
      robotCode: 'rc',
      fetchFn,
    });
    const config = DingTalkConfigSchema.parse({
      templates: { ai_stream_card: 'tpl_stream.schema' },
    });
    const renderer = new DingTalkCardRenderer({ client, config, windowMs: 60 });

    const space = { spaceType: 'IM_ROBOT' as const, spaceId: 'staff_1' };
    await renderer.renderStreamUpdate(space, {
      sessionId: 'chat:main',
      runId: 'run_1',
      shortId: null,
      title: 'Demo',
      statusLabel: '⚡ 执行中',
      phase: 'running',
      contentMarkdown: 'chunk 1',
      traceLines: [],
      isFinal: false,
    });

    // Push 10 rapid chunks within 10ms -> should batch into <= 1 intermediate frame
    for (let i = 2; i <= 10; i++) {
      renderer.throttler.pushContent('stream:run_1', `chunk ${i}`);
    }

    const hugeFinal = 'A'.repeat(6000);
    await renderer.renderStreamUpdate(space, {
      sessionId: 'chat:main',
      runId: 'run_1',
      shortId: null,
      title: 'Demo',
      statusLabel: '✅ 已完成',
      phase: 'completed',
      contentMarkdown: hugeFinal,
      traceLines: [],
      isFinal: true,
    });

    const apiCalls = calls.filter((c) => !c.url.endsWith('/accessToken'));
    const finalizeIdx = apiCalls.findIndex(
      (c) => c.url.endsWith('/v1.0/card/streaming') && c.body['isFinalize'] === true,
    );
    const terminalInstancesIdx = apiCalls.findIndex(
      (c) => c.url.endsWith('/v1.0/card/instances'),
    );

    expect(finalizeIdx).toBeGreaterThan(0);
    expect(terminalInstancesIdx).toBeGreaterThan(finalizeIdx);

    const finalStreamContent = String(apiCalls[finalizeIdx]?.body['content'] ?? '');
    expect(Buffer.byteLength(finalStreamContent, 'utf8')).toBeLessThanOrEqual(MAX_DINGTALK_CARD_BYTES);
    expect(truncateCardMarkdown(hugeFinal).truncated).toBe(true);
  });

  it('auto-falls back to Markdown on Forbidden.AccessDenied with 10m cooldown and parses reply approval', async () => {
    const { fetchFn, calls } = createMockFetch((url) => {
      if (url.endsWith('/v1.0/card/instances/createAndDeliver')) {
        return new Response(JSON.stringify({ code: 'Forbidden.AccessDenied' }), { status: 403 });
      }
      return new Response(JSON.stringify({ processQueryKey: 'md_msg_1' }), { status: 200 });
    });

    const client = new DingTalkOpenApiClient({
      appKey: 'ak',
      appSecret: 'as',
      robotCode: 'rc',
      fetchFn,
    });
    const config = DingTalkConfigSchema.parse({
      templates: { approval_card: 'tpl_appr.schema' },
    });
    const renderer = new DingTalkCardRenderer({ client, config });

    const req: ApprovalRequest = {
      approvalId: 'apr_01J9X8P4Q',
      runId: 'run_1',
      sessionId: 'chat:main',
      stepIndex: 1,
      toolName: 'run_shell',
      toolCallId: 'c1',
      argsSha256: 'a'.repeat(64),
      riskLevel: 'HIGH',
      policyRuleId: 'shell.default',
      summaryMarkdown: 'echo hi > /tmp/a.txt',
      channelCards: [],
      status: 'PENDING',
      approverChannelId: null,
      decidedBy: null,
      approverStaffId: null,
      userInstruction: null,
      createdAtMs: 1700000000000,
      expiresAtMs: 1700001800000,
      decidedAtMs: null,
    };

    const first = await renderer.deliverApproval(
      { spaceType: 'IM_ROBOT', spaceId: 'staff_1' },
      { request: req, shortId: '#2', targetSpaces: [] },
    );
    expect(first.degraded).toBe(true);
    expect(renderer.fallback.isInCooldown()).toBe(true);

    // Second call during cooldown skips createAndDeliver completely
    const deliverCallsBefore = calls.filter((c) => c.url.endsWith('/createAndDeliver')).length;
    await renderer.deliverApproval(
      { spaceType: 'IM_ROBOT', spaceId: 'staff_1' },
      { request: req, shortId: '#2', targetSpaces: [] },
    );
    const deliverCallsAfter = calls.filter((c) => c.url.endsWith('/createAndDeliver')).length;
    expect(deliverCallsAfter).toBe(deliverCallsBefore);

    expect(parseFallbackApprovalReply('批准')).toEqual({ decision: 'approve' });
    expect(parseFallbackApprovalReply('拒绝 分支不对')).toEqual({
      decision: 'reject',
      operatorInstruction: '分支不对',
    });
    expect(parseFallbackApprovalReply('重做 只改测试文件')).toEqual({
      decision: 'revise',
      operatorInstruction: '只改测试文件',
    });
    expect(parseFallbackApprovalReply('随便聊聊')).toBeNull();
  });

  it('sends readable /cost Markdown when the dashboard card template is absent', async () => {
    const { fetchFn, calls } = createMockFetch();
    const client = new DingTalkOpenApiClient({ appKey: 'ak', appSecret: 'as', robotCode: 'rc', fetchFn });
    const renderer = new DingTalkCardRenderer({ client, config: DingTalkConfigSchema.parse({}) });
    const result = await renderer.renderDashboard(
      { spaceType: 'IM_ROBOT', spaceId: 'staff_1' },
      {
        viewMode: 'COST', period: 'today',
        payload: { title: '模型额度与成本总览', bodyMarkdown: 'Codex CLI：就绪\nAPI 消费：$0.0000' },
      },
    );
    expect(result.degraded).toBe(true);
    const sent = calls.find((c) => c.url.endsWith('/v1.0/robot/oToMessages/batchSend'));
    const msg = JSON.parse(String(sent?.body['msgParam'])) as { text: string };
    expect(msg.text).toContain('Codex CLI：就绪');
    expect(msg.text).toContain('API 消费：$0.0000');
    expect(msg.text).not.toContain('```json');
  });
});
