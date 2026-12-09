import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CanonicalChunk, ModelGateway, ModelGatewayRequest, QuotaSnapshot } from '@powerstation/shared';
import { AgentLoop, TaskManager } from '../../agent/index.js';
import { openHubDatabase, runMigrations } from '../../db/index.js';
import { PowerKernel } from '../../kernel/index.js';
import { ApprovalService, AuditLogService, PolicyGuard, SecretRedactor } from '../../security/index.js';
import { initDefaultConfigs } from '../../storage/fs-ssot.js';
import { InMemoryKeychainBackend, KeychainStore } from '../../storage/keychain.js';
import { HubLogger } from '../../storage/logger.js';
import { createAdminApp } from '../admin-server.js';

const tempDirs: string[] = [];

const noopGateway: ModelGateway = {
  async *stream(_req: ModelGatewayRequest): AsyncIterable<CanonicalChunk> {
    yield { type: 'done', finishReason: 'stop' };
  },
  async getQuotaSnapshot(): Promise<QuotaSnapshot> {
    return {
      capturedAtMs: Date.now(),
      cli: {
        codex: { status: 'NOT_FOUND', usedIn5hWindow: 0, usedInWeek: 0, cooldownUntilMs: null },
        gemini: { status: 'NOT_FOUND', usedToday: 0, cooldownUntilMs: null },
      },
      api: {
        todayCostUsd: 0,
        dailySoftLimitUsd: 4,
        dailyHardLimitUsd: 5,
        cacheSavedTodayUsd: 0,
        budgetAlertLevel: 'NORMAL',
        byChannel: {},
      },
    };
  },
};

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T3.11 Admin security-tools routes (policy/evaluate, webhooks/dry-run, seatbelt-selftest, worktrees)', () => {
  it('evaluates policy rules, runs zero-side-effect webhook dry-run, runs Seatbelt self-test, and lists worktrees', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-sec-tools-'));
    tempDirs.push(tmpDir);
    const paths = initDefaultConfigs(tmpDir);
    const db = openHubDatabase(paths.dbPath);
    runMigrations(db);
    const logger = new HubLogger({ baseLevel: 'info' });
    const kc = new KeychainStore(new InMemoryKeychainBackend());
    const kernel = new PowerKernel({ paths, db, keychain: kc, logger });
    await kernel.boot({ skipCrashCheck: true });

    const redactor = new SecretRedactor(() => kc.getLoadedSecretValues());
    const audit = new AuditLogService(kernel.ctx.daos.auditLog, redactor);
    const approvalService = new ApprovalService(kernel.ctx, audit);
    const loop = new AgentLoop({
      ctx: kernel.ctx,
      modelGateway: noopGateway,
      policyGuard: new PolicyGuard(kernel.ctx.configBus.getPolicyConfig()),
      approvalService,
      auditLog: audit,
      redactor,
    });
    const taskManager = new TaskManager({ ctx: kernel.ctx, agentLoop: loop, approvalService, auditLog: audit });
    const { app, sseBroker } = createAdminApp({ kernel, taskManager, approvalService });

    const headers = {
      host: '127.0.0.1:4789',
      origin: 'http://127.0.0.1:4789',
      'x-hub-csrf': '1',
      'content-type': 'application/json',
    };

    try {
      // 1. Policy evaluate (~/.ssh read -> TIER_2_DENY)
      const polRes = await app.request('http://127.0.0.1:4789/api/admin/v1/policy/evaluate', {
        method: 'POST',
        headers,
        body: JSON.stringify({ kind: 'read_file', target: '~/.ssh/id_ed25519' }),
      });
      expect(polRes.status).toBe(200);
      const polBody = (await polRes.json()) as { ok: boolean; data: { tier: string } };
      expect(polBody.ok).toBe(true);
      expect(polBody.data.tier).toBe('TIER_2_DENY');

      // 2. Webhook dry-run
      const whRes = await app.request('http://127.0.0.1:4789/api/admin/v1/webhooks/dry-run', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          source: 'github',
          headers: { 'x-github-event': 'pull_request' },
          rawBody: JSON.stringify({ action: 'opened', avatar_url: 'https://x.test/a.png', title: 'PR 1' }),
        }),
      });
      expect(whRes.status).toBe(200);
      const whBody = (await whRes.json()) as {
        ok: boolean;
        data: { drop: boolean; stages: unknown[]; prunedPreview: Record<string, unknown> };
      };
      expect(whBody.ok).toBe(true);
      expect(whBody.data.drop).toBe(false);
      expect(whBody.data.stages).toHaveLength(5);
      expect(whBody.data.prunedPreview['avatar_url']).toBeUndefined();

      // 3. Seatbelt 4-item self-test
      const sbRes = await app.request('http://127.0.0.1:4789/api/admin/v1/security/seatbelt-selftest', {
        method: 'POST',
        headers,
      });
      expect(sbRes.status).toBe(200);
      const sbBody = (await sbRes.json()) as { ok: boolean; data: { ok: boolean; checks: unknown[] } };
      expect(sbBody.ok).toBe(true);
      expect(sbBody.data.ok).toBe(true);
      expect(sbBody.data.checks).toHaveLength(4);

      // 4. Worktrees list
      const wtRes = await app.request('http://127.0.0.1:4789/api/admin/v1/worktrees', {
        method: 'GET',
        headers: { host: '127.0.0.1:4789' },
      });
      expect(wtRes.status).toBe(200);
      const wtBody = (await wtRes.json()) as { ok: boolean; data: { worktrees: unknown[] } };
      expect(wtBody.ok).toBe(true);
      expect(Array.isArray(wtBody.data.worktrees)).toBe(true);
    } finally {
      sseBroker.dispose();
      await kernel.shutdown('test done');
      logger.close();
      db.close();
    }
  });
});
