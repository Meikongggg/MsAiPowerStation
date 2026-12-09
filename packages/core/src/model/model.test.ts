import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CanonicalChunk, ModelGatewayRequest } from '@powerstation/shared';
import { openHubDatabase, runMigrations, type SqliteDb } from '../db/index.js';
import { PowerKernel } from '../kernel/index.js';
import { GeminiApiModule } from '../modules/model-gemini-api/index.js';
import { OpenAiApiModule } from '../modules/model-openai-api/index.js';
import { initDefaultConfigs } from '../storage/fs-ssot.js';
import { InMemoryKeychainBackend, KeychainStore } from '../storage/keychain.js';
import { HubLogger } from '../storage/logger.js';
import type { HubPaths } from '../storage/paths.js';
import { HubModelGateway } from './gateway.js';

function sseResponse(lines: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(lines.join('\n') + '\n'));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('T1.8 OpenAI/Gemini ModelProviderAdapters & ModelGateway', () => {
  let tmpDir: string;
  let paths: HubPaths;
  let db: SqliteDb;
  let logger: HubLogger;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msai-t18-'));
    paths = initDefaultConfigs(tmpDir);
    db = openHubDatabase(paths.dbPath);
    runMigrations(db);
    logger = new HubLogger({ baseLevel: 'info' });
  });

  afterEach(() => {
    logger.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists authoritative window percentages and hides stale readings', async () => {
    const kernel = new PowerKernel({ paths, db, keychain: new KeychainStore(new InMemoryKeychainBackend()), logger });
    await kernel.boot({ skipCrashCheck: true });
    try {
      const now = Date.now();
      const gateway = new HubModelGateway(kernel.ctx, {
        async readCodex() { return {
          fiveHour: { usedPct: 20, remainingPct: 80, resetAtMs: now + 3600000, observedAtMs: now },
          weekly: { usedPct: 55, remainingPct: 45, resetAtMs: null, observedAtMs: now },
        }; },
        async readAgy() { return { fiveHour: null, weekly: null }; },
      });
      const snapshot = await gateway.getQuotaSnapshot();
      expect(snapshot.cli.codex.windows?.fiveHour?.remainingPct).toBe(80);
      expect(snapshot.cli.codex.windows?.weekly?.usedPct).toBe(55);
      expect(db.prepare("SELECT quota_pct FROM cli_quota_snapshots WHERE provider='codex_cli' AND window_type='weekly'").get()).toMatchObject({ quota_pct: 55 });
      kernel.ctx.daos.cliQuota.upsertSnapshot({ provider: 'codex_cli', windowType: 'weekly', quotaPct: 55, lastProbeAtMs: now - 11 * 60_000 });
      expect((await gateway.getQuotaSnapshot()).cli.codex.windows?.weekly).toBeNull();
    } finally { await kernel.shutdown(); }
  });

  it('streams OpenAI text + tool calls + usage and records ledger cost', async () => {
    const kc = new KeychainStore(new InMemoryKeychainBackend());
    kc.set('openai.api_key', 'sk-proj-test1234567890abcdef');

    const mockOpenAiFetch: typeof fetch = async () =>
      sseResponse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello ' } }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'world' } }] })}`,
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, id: 'call_1', function: { name: 'list_dir', arguments: '{"path":"."}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
        })}`,
        `data: ${JSON.stringify({
          choices: [],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 200,
            prompt_tokens_details: { cached_tokens: 500 },
          },
        })}`,
        'data: [DONE]',
      ]);

    const kernel = new PowerKernel({ paths, db, keychain: kc, logger });
    kernel.registerModule(new OpenAiApiModule({ fetchFn: mockOpenAiFetch }));
    await kernel.boot({ skipCrashCheck: true });

    kernel.ctx.daos.sessions.upsertSession({
      sessionId: 'chat:main',
      shortId: null,
      sessionKey: 'chat:main',
      scopeType: 'global',
      title: 'Main',
    });
    kernel.ctx.daos.sessions.createTaskRun({
      runId: 'run_1',
      sessionId: 'chat:main',
      triggerSource: 'dingtalk_chat',
    });

    const gateway = new HubModelGateway(kernel.ctx);
    const req: ModelGatewayRequest = {
      systemBlocks: { l0SystemPrompt: 'sys', l2FrozenProfileAndSkillsIndex: '', l3TaskAnchorAndWorkingState: '' },
      tools: [{ name: 'list_dir', description: 'List dir', inputJsonSchema: { type: 'object' } }],
      messages: [
        {
          msgId: 'm1',
          sessionId: 'chat:main',
          role: 'user',
          blocks: [{ type: 'text', text: 'hi' }],
          tainted: false,
          createdAtMs: Date.now(),
        },
      ],
      routingHint: {
        sessionId: 'chat:main',
        runId: 'run_1',
        preferredTier: 'L2',
        reasoningEffort: 'medium',
        preferSubscriptionCli: false,
      },
    };

    const chunks: CanonicalChunk[] = [];
    for await (const c of gateway.stream(req)) {
      chunks.push(c);
    }

    expect(chunks.filter((c) => c.type === 'text_delta').map((c) => c.text).join('')).toBe('Hello world');
    expect(chunks.some((c) => c.type === 'tool_call_complete' && c.toolName === 'list_dir')).toBe(true);
    const usageChunk = chunks.find((c) => c.type === 'usage');
    expect(usageChunk?.type === 'usage' && usageChunk.usage.estimatedCostUsd).toBeGreaterThan(0);

    const quota = await gateway.getQuotaSnapshot();
    expect(quota.api.todayCostUsd).toBeGreaterThan(0);
    await kernel.shutdown();
  });

  it('falls back horizontally from OpenAI 429 to Gemini API seamlessly', async () => {
    const kc = new KeychainStore(new InMemoryKeychainBackend());
    kc.set('openai.api_key', 'sk-proj-test1234567890abcdef');
    kc.set('gemini.api_key', 'AIzaSyTest123456789012345678901234567890');

    const mockOpenAi429: typeof fetch = async () => new Response('rate limited', { status: 429 });
    const mockGeminiOk: typeof fetch = async () =>
      sseResponse([
        `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Fallback from Gemini' }] } }] })}`,
        `data: ${JSON.stringify({ usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 50 } })}`,
      ]);

    const kernel = new PowerKernel({ paths, db, keychain: kc, logger });
    kernel.registerModule(new OpenAiApiModule({ fetchFn: mockOpenAi429 }));
    kernel.registerModule(new GeminiApiModule({ fetchFn: mockGeminiOk }));
    await kernel.boot({ skipCrashCheck: true });

    kernel.ctx.daos.sessions.upsertSession({
      sessionId: 'chat:main',
      shortId: null,
      sessionKey: 'chat:main',
      scopeType: 'global',
      title: 'Main',
    });
    kernel.ctx.daos.sessions.createTaskRun({
      runId: 'run_2',
      sessionId: 'chat:main',
      triggerSource: 'dingtalk_chat',
    });

    const gateway = new HubModelGateway(kernel.ctx);
    const chunks: CanonicalChunk[] = [];
    for await (const c of gateway.stream({
      systemBlocks: { l0SystemPrompt: 'sys', l2FrozenProfileAndSkillsIndex: '', l3TaskAnchorAndWorkingState: '' },
      tools: [],
      messages: [],
      volatileTailText: 'test fallback',
      routingHint: {
        sessionId: 'chat:main',
        runId: 'run_2',
        preferredTier: 'L2',
        reasoningEffort: 'medium',
        preferSubscriptionCli: false,
      },
    })) {
      chunks.push(c);
    }

    expect(chunks.some((c) => c.type === 'meta' && c.channel === 'gemini_api')).toBe(true);
    expect(chunks.filter((c) => c.type === 'text_delta').map((c) => c.text).join('')).toBe(
      'Fallback from Gemini',
    );
    await kernel.shutdown();
  });
});
