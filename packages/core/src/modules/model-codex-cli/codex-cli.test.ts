import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CanonicalChunk, ModelGatewayRequest } from '@powerstation/shared';
import { CliQuotaDao, openHubDatabase, runMigrations, type SqliteDb } from '../../db/index.js';
import { CliQuotaManager } from '../../model/cli-quota-manager.js';
import { CodexCliProvider } from './provider.js';
import { runCodexCliProcess } from './runner.js';

function baseReq(): ModelGatewayRequest {
  return {
    systemBlocks: {
      l0SystemPrompt: 'sys',
      l2FrozenProfileAndSkillsIndex: '',
      l3TaskAnchorAndWorkingState: '',
    },
    tools: [],
    messages: [],
    volatileTailText: 'hello codex',
    routingHint: {
      sessionId: 'chat:main',
      runId: 'run_codex_1',
      preferredTier: 'L2',
      reasoningEffort: 'medium',
      preferSubscriptionCli: true,
    },
  };
}

describe('T2.2 model-codex-cli adapter & silence watchdog', () => {
  let tmpDir: string;
  let db: SqliteDb;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msai-t22-'));
    db = openHubDatabase(path.join(tmpDir, 'hub.db'));
    runMigrations(db);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('streams stdout text at $0 cost and records CLI quota usage', async () => {
    const quota = new CliQuotaManager(new CliQuotaDao(db));
    const provider = new CodexCliProvider({
      quotaManager: quota,
      runProcess: async (opts) => {
        opts.onChunk?.('Codex Pro reply');
        return {
          exitCode: 0,
          stdout: 'Codex Pro reply',
          stderr: '',
          timedOut: null,
          aborted: false,
          rateLimited: false,
        };
      },
    });

    const chunks: CanonicalChunk[] = [];
    for await (const c of provider.stream(baseReq())) {
      chunks.push(c);
    }

    expect(chunks.some((c) => c.type === 'text_delta' && c.text === 'Codex Pro reply')).toBe(true);
    const usage = chunks.find((c) => c.type === 'usage');
    expect(usage?.type === 'usage' && usage.usage.estimatedCostUsd).toBe(0);
    expect(quota.getProviderView('codex_cli').usedRequests).toBe(1);
  });

  it('detects 429 rate limit, activates cooldown, and emits retryable MR_CHANNEL_RATE_LIMITED', async () => {
    const quota = new CliQuotaManager(new CliQuotaDao(db));
    const provider = new CodexCliProvider({
      quotaManager: quota,
      runProcess: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'Error 429: usage limit reached for 5h window',
        timedOut: null,
        aborted: false,
        rateLimited: true,
      }),
    });

    const chunks: CanonicalChunk[] = [];
    for await (const c of provider.stream(baseReq())) {
      chunks.push(c);
    }

    const err = chunks.find((c) => c.type === 'error');
    expect(err?.type === 'error' && err.code).toBe('MR_CHANNEL_RATE_LIMITED');
    expect(err?.type === 'error' && err.retryable).toBe(true);
    expect(quota.isCoolingDown('codex_cli')).toBe(true);
  });

  it('kills silent hung CLI process group via silence watchdog', async () => {
    const res = await runCodexCliProcess({
      bin: process.execPath,
      extraArgs: ['-e', 'setInterval(() => {}, 10000)'],
      prompt: 'ignored',
      silenceTimeoutMs: 150,
      totalTimeoutMs: 2000,
    });

    expect(res.timedOut).toBe('silence');
  });

  it('does not misclassify exitCode=0 stdout mentioning 429/quota as rateLimited', async () => {
    const res = await runCodexCliProcess({
      bin: process.execPath,
      extraArgs: ['-e', 'console.log("Architecture supports 429 rate limit and quota fallback")'],
      prompt: 'ignored',
      silenceTimeoutMs: 2000,
      totalTimeoutMs: 5000,
    });

    expect(res.exitCode).toBe(0);
    expect(res.rateLimited).toBe(false);
    expect(res.stdout).toContain('429 rate limit');
  });
});
