import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CanonicalChunk, ModelGatewayRequest } from '@powerstation/shared';
import { openHubDatabase, runMigrations, type SqliteDb } from '../db/index.js';
import { PowerKernel } from '../kernel/index.js';
import { CodexCliModule } from '../modules/model-codex-cli/index.js';
import { GeminiCliModule } from '../modules/model-gemini-cli/index.js';
import { initDefaultConfigs } from '../storage/fs-ssot.js';
import { InMemoryKeychainBackend, KeychainStore } from '../storage/keychain.js';
import { HubLogger } from '../storage/logger.js';
import type { HubPaths } from '../storage/paths.js';
import { HubModelGateway } from './gateway.js';
import { AutoEscalationTracker, classifyTierHeuristic, parseInlineTierOverride } from './router.js';

describe('T2.8 Smart routing, CLI failover, Auto-Escalation & budget breaker', () => {
  let tmpDir: string;
  let paths: HubPaths;
  let db: SqliteDb;
  let logger: HubLogger;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msai-t28-'));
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

  it('parses inline @L3/@codex overrides, classifies heuristics, and caps Auto-Escalation at 2 per task', () => {
    expect(parseInlineTierOverride('@L3 深度排查死锁')).toEqual({
      overrideAlias: 'L3',
      cleanedText: '深度排查死锁',
    });
    expect(parseInlineTierOverride('@codex 修单测')).toEqual({
      overrideAlias: 'codex_cli:auto',
      cleanedText: '修单测',
    });
    expect(classifyTierHeuristic('你好')).toBe('L1');
    expect(classifyTierHeuristic('请深度排查这个并发死锁根因分析')).toBe('L3');
    expect(classifyTierHeuristic('帮我加个接口')).toBe('L2');

    const tracker = new AutoEscalationTracker(2);
    expect(tracker.recordFailure('run_1', 'L2', 'TypeError: x').shouldEscalate).toBe(false);
    const esc1 = tracker.recordFailure('run_1', 'L2', 'TypeError: x', 'Tried null check');
    expect(esc1.shouldEscalate).toBe(true);
    expect(esc1.nextTier).toBe('L3');
    expect(esc1.handoffNote).toContain('Tried null check');

    // Second escalation allowed
    tracker.recordFailure('run_1', 'L2', 'RangeError');
    expect(tracker.recordFailure('run_1', 'L2', 'RangeError').shouldEscalate).toBe(true);

    // Third escalation blocked by hard cap (2)
    tracker.recordFailure('run_1', 'L2', 'SyntaxError');
    expect(tracker.recordFailure('run_1', 'L2', 'SyntaxError').shouldEscalate).toBe(false);
  });

  it('fails over horizontally from Codex CLI (429) to Gemini CLI and allows free CLI even at LIMIT_100 API budget', async () => {
    fs.writeFileSync(
      paths.modelsYaml,
      [
        'version: "1.0"',
        'tiers:',
        '  L0: []',
        '  L1: ["codex_cli:auto", "gemini_cli:auto"]',
        '  L2: ["codex_cli:auto", "gemini_cli:auto"]',
        '  L3: ["codex_cli:auto", "gemini_cli:auto"]',
        'budget:',
        '  daily_soft_limit_usd: 1',
        '  daily_hard_limit_usd: 1',
        '  per_task_limit_usd: 1',
      ].join('\n'),
      'utf8',
    );

    const kc = new KeychainStore(new InMemoryKeychainBackend());
    const kernel = new PowerKernel({ paths, db, keychain: kc, logger });
    kernel.registerModule(
      new CodexCliModule({
        runProcess: async () => ({
          exitCode: 1,
          stdout: '',
          stderr: '429 usage limit',
          timedOut: null,
          aborted: false,
          rateLimited: true,
        }),
      }),
    );
    kernel.registerModule(
      new GeminiCliModule({
        runProcess: async (opts) => {
          opts.onChunk?.('Handled by Gemini Pro CLI');
          return {
            exitCode: 0,
            stdout: 'Handled by Gemini Pro CLI',
            stderr: '',
            timedOut: null,
            aborted: false,
            rateLimited: false,
          };
        },
      }),
    );
    await kernel.boot({ skipCrashCheck: true });

    kernel.ctx.daos.sessions.upsertSession({
      sessionId: 'chat:main',
      shortId: null,
      sessionKey: 'chat:main',
      scopeType: 'global',
      title: 'Main',
    });
    kernel.ctx.daos.sessions.createTaskRun({
      runId: 'run_cli_fo',
      sessionId: 'chat:main',
      triggerSource: 'dingtalk_chat',
    });

    // Exhaust daily API budget ($2 > $1 hard limit) -> free CLI must still proceed!
    kernel.ctx.daos.ledger.record({
      runId: 'run_cli_fo',
      sessionId: 'chat:main',
      channel: 'openai_api',
      tier: 'L3',
      provider: 'openai',
      model: 'gpt-6.2-sol',
      inputTokens: 1000,
      cachedInputTokens: 0,
      outputTokens: 1000,
      reasoningTokens: 0,
      costUsd: 2.0,
      cacheSavedUsd: 0,
      latencyMs: 100,
      status: 'OK',
    });

    const gateway = new HubModelGateway(kernel.ctx);
    const req: ModelGatewayRequest = {
      systemBlocks: { l0SystemPrompt: 'sys', l2FrozenProfileAndSkillsIndex: '', l3TaskAnchorAndWorkingState: '' },
      tools: [],
      messages: [],
      volatileTailText: 'fix bug',
      routingHint: {
        sessionId: 'chat:main',
        runId: 'run_cli_fo',
        preferredTier: 'L2',
        reasoningEffort: 'medium',
        preferSubscriptionCli: true,
      },
    };

    const chunks: CanonicalChunk[] = [];
    for await (const c of gateway.stream(req)) {
      chunks.push(c);
    }

    expect(chunks.some((c) => c.type === 'text_delta' && c.text.includes('Gemini Pro CLI'))).toBe(true);
    const quota = await gateway.getQuotaSnapshot();
    expect(quota.cli.codex.status).toBe('COOLDOWN');
    expect(quota.cli.gemini.status).toBe('READY');
    expect(quota.cli.gemini.usedToday).toBe(1);
    await kernel.shutdown();
  });
});
