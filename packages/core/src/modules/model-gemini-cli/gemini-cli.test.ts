import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CanonicalChunk, ModelGatewayRequest } from '@powerstation/shared';
import { CliQuotaDao, openHubDatabase, runMigrations, type SqliteDb } from '../../db/index.js';
import { CliQuotaManager } from '../../model/cli-quota-manager.js';
import { GeminiCliProvider } from './provider.js';
import { runGeminiCliProcess } from './runner.js';

function baseReq(): ModelGatewayRequest {
  return {
    systemBlocks: {
      l0SystemPrompt: 'sys',
      l2FrozenProfileAndSkillsIndex: '',
      l3TaskAnchorAndWorkingState: '',
    },
    tools: [],
    messages: [],
    volatileTailText: 'hello gemini cli',
    routingHint: {
      sessionId: 'chat:main',
      runId: 'run_gem_1',
      preferredTier: 'L2',
      reasoningEffort: 'medium',
      preferSubscriptionCli: true,
    },
  };
}

describe('T2.3 model-gemini-cli adapter & silence watchdog', () => {
  let tmpDir: string;
  let db: SqliteDb;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msai-t23-'));
    db = openHubDatabase(path.join(tmpDir, 'hub.db'));
    runMigrations(db);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('streams Gemini CLI output at $0 cost and increments daily quota counter', async () => {
    const quota = new CliQuotaManager(new CliQuotaDao(db));
    const provider = new GeminiCliProvider({
      quotaManager: quota,
      runProcess: async (opts) => {
        opts.onChunk?.('Gemini Pro CLI reply');
        return {
          exitCode: 0,
          stdout: 'Gemini Pro CLI reply',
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

    expect(chunks.some((c) => c.type === 'text_delta' && c.text === 'Gemini Pro CLI reply')).toBe(true);
    expect(quota.getProviderView('gemini_cli').usedRequests).toBe(1);
  });

  it('detects RESOURCE_EXHAUSTED 429 and starts cooldown window', async () => {
    const quota = new CliQuotaManager(new CliQuotaDao(db));
    const provider = new GeminiCliProvider({
      quotaManager: quota,
      runProcess: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'RESOURCE_EXHAUSTED: daily quota exceeded',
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
    expect(quota.isCoolingDown('gemini_cli')).toBe(true);
  });

  it('kills silent hung Gemini CLI process group via silence watchdog', async () => {
    const res = await runGeminiCliProcess({
      bin: process.execPath,
      extraArgs: ['-e', 'setInterval(() => {}, 10000)'],
      prompt: 'ignored',
      silenceTimeoutMs: 150,
      totalTimeoutMs: 2000,
    });

    expect(res.timedOut).toBe('silence');
  });

  it('defaults to agy binary in plan mode and ignores 429 keywords when exitCode=0', async () => {
    let seenBin = '';
    let seenMode = '';
    const provider = new GeminiCliProvider({
      runProcess: async (opts) => {
        seenBin = opts.bin ?? '';
        seenMode = opts.mode ?? '';
        opts.onChunk?.('Antigravity Pro reply mentioning 429 quota');
        return {
          exitCode: 0,
          stdout: 'Antigravity Pro reply mentioning 429 quota',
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

    expect(seenBin).toBe('agy');
    expect(seenMode).toBe('plan');
    expect(chunks.some((c) => c.type === 'text_delta' && c.text.includes('Antigravity Pro'))).toBe(true);
  });
});
