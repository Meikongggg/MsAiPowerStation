import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CanonicalChunk, ModelGateway, ModelGatewayRequest, QuotaSnapshot } from '@powerstation/shared';
import { AgentLoop, TaskManager } from '../../agent/index.js';
import { LedgerDao, openHubDatabase, RawEventsDao, runMigrations } from '../../db/index.js';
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

describe('T4.7 Analytics & Quota SQLite summary API', () => {
  it('handles empty DB without NaN and accurately aggregates ledger + webhook funnel', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-analytics-test-'));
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

    try {
      // 1. Empty DB -> zero NaN
      const emptyRes = await app.request('http://127.0.0.1:4789/api/admin/v1/analytics/summary?range=today', {
        headers: { host: '127.0.0.1:4789' },
      });
      expect(emptyRes.status).toBe(200);
      const emptyBody = (await emptyRes.json()) as {
        ok: boolean;
        data: { cost: { cacheHitRatio: number; totalCostUsd: number }; webhookFunnel: { noiseReductionRatio: number } };
      };
      expect(emptyBody.ok).toBe(true);
      expect(emptyBody.data.cost.totalCostUsd).toBe(0);
      expect(emptyBody.data.cost.cacheHitRatio).toBe(0);
      expect(emptyBody.data.webhookFunnel.noiseReductionRatio).toBe(0);

      // 2. Seed ledger + raw_events
      const ledger = new LedgerDao(db);
      ledger.record({
        channel: 'openai_api',
        tier: 'L2',
        provider: 'openai',
        model: 'gpt-6.2-sol',
        inputTokens: 1000,
        cachedInputTokens: 600,
        outputTokens: 200,
        costUsd: 0.25,
        cacheSavedUsd: 0.1,
        latencyMs: 850,
        status: 'OK',
      });
      const rawDao = new RawEventsDao(db);
      rawDao.insertIdempotent({
        eventId: 'ev_f1',
        source: 'github',
        dedupKey: 'k1',
        eventType: 'issue',
        payloadJson: '{}',
        pipelineStage: 'PREFILTERED',
      });
      rawDao.insertIdempotent({
        eventId: 'ev_f2',
        source: 'github',
        dedupKey: 'k2',
        eventType: 'pr',
        payloadJson: '{}',
        pipelineStage: 'DISPATCHED',
      });

      const res = await app.request('http://127.0.0.1:4789/api/admin/v1/analytics/summary?range=7d', {
        headers: { host: '127.0.0.1:4789' },
      });
      const body = (await res.json()) as {
        ok: boolean;
        data: {
          cost: { totalCostUsd: number; cacheHitRatio: number };
          routing: { totalRequests: number };
          webhookFunnel: { totalInbound: number; noiseReductionRatio: number };
        };
      };
      expect(body.data.cost.totalCostUsd).toBe(0.25);
      expect(body.data.cost.cacheHitRatio).toBeCloseTo(0.6, 2);
      expect(body.data.routing.totalRequests).toBe(1);
      expect(body.data.webhookFunnel.totalInbound).toBe(2);
      expect(body.data.webhookFunnel.noiseReductionRatio).toBeCloseTo(0.5, 2);
    } finally {
      sseBroker.dispose();
      await kernel.shutdown('test done');
      logger.close();
      db.close();
    }
  });
});
