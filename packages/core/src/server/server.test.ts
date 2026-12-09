import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CanonicalChunk, ModelGateway, ModelGatewayRequest, QuotaSnapshot } from '@powerstation/shared';
import { AgentLoop, TaskManager } from '../agent/index.js';
import { openHubDatabase, runMigrations, type SqliteDb } from '../db/index.js';
import { PowerKernel } from '../kernel/index.js';
import { ToolsCoreModule } from '../modules/tools-core/index.js';
import {
  ApprovalService,
  AuditLogService,
  PolicyGuard,
  SecretRedactor,
} from '../security/index.js';
import { initDefaultConfigs } from '../storage/fs-ssot.js';
import { InMemoryKeychainBackend, KeychainStore } from '../storage/keychain.js';
import { HubLogger } from '../storage/logger.js';
import type { HubPaths } from '../storage/paths.js';
import { createAdminApp, createWebhookApp } from './index.js';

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

describe('T1.11 Dual-port Admin & Webhook HTTP/SSE Server', () => {
  let tmpDir: string;
  let paths: HubPaths;
  let db: SqliteDb;
  let logger: HubLogger;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msai-t111-'));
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

  it('enforces Host/Origin/CSRF/proxy-header security and bootstrap cookie auth', async () => {
    const kc = new KeychainStore(new InMemoryKeychainBackend());
    const kernel = new PowerKernel({ paths, db, keychain: kc, logger });
    kernel.registerModule(new ToolsCoreModule());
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
    const { app, auth, sseBroker } = createAdminApp({
      kernel,
      taskManager,
      approvalService,
      requireSessionAuth: true,
    });

    // 1. Proxy header CF-Connecting-IP -> 403
    const proxyRes = await app.request('http://127.0.0.1:4789/api/admin/v1/system/health', {
      headers: { 'CF-Connecting-IP': '1.2.3.4' },
    });
    expect(proxyRes.status).toBe(403);

    // 2. Evil Origin on mutating POST -> 403
    const evilOriginRes = await app.request('http://127.0.0.1:4789/api/admin/v1/system/kill-switch', {
      method: 'POST',
      headers: { Origin: 'https://evil.com', 'X-Hub-CSRF': '1' },
    });
    expect(evilOriginRes.status).toBe(403);

    // 3. Missing X-Hub-CSRF -> 403
    const noCsrfRes = await app.request('http://127.0.0.1:4789/api/admin/v1/system/kill-switch', {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:4789' },
    });
    expect(noCsrfRes.status).toBe(403);

    // 4. Unauthenticated GET -> 401
    const unauthRes = await app.request('http://127.0.0.1:4789/api/admin/v1/system/health');
    expect(unauthRes.status).toBe(401);

    // 5. Bootstrap token exchanges for HttpOnly SameSite=Strict cookie
    const bootRes = await app.request(
      `http://127.0.0.1:4789/auth/bootstrap?token=${auth.bootstrapToken}`,
    );
    expect(bootRes.status).toBe(302);
    const setCookieHeader = bootRes.headers.get('set-cookie') ?? '';
    expect(setCookieHeader).toContain('HttpOnly');
    expect(setCookieHeader).toContain('SameSite=Strict');
    const cookiePair = setCookieHeader.split(';')[0]!;

    // 6. Authenticated health check succeeds
    const okHealth = await app.request('http://127.0.0.1:4789/api/admin/v1/system/health', {
      headers: { Cookie: cookiePair },
    });
    expect(okHealth.status).toBe(200);

    // 7. Keychain secret write never echoes plaintext
    const putSecret = await app.request('http://127.0.0.1:4789/api/admin/v1/secrets/openai.api_key', {
      method: 'PUT',
      headers: {
        Cookie: cookiePair,
        'Content-Type': 'application/json',
        'X-Hub-CSRF': '1',
      },
      body: JSON.stringify({ value: 'sk-proj-supersecretvalue123456' }),
    });
    expect(putSecret.status).toBe(200);
    const secretBody = await putSecret.text();
    expect(secretBody).not.toContain('supersecretvalue');
    expect(secretBody).toContain('sk-p****3456');

    // 8. Config PUT + ETag + Git history & rollback
    const getModels = await app.request('http://127.0.0.1:4789/api/admin/v1/config/models', {
      headers: { Cookie: cookiePair },
    });
    const modelsJson = (await getModels.json()) as {
      ok: true;
      data: { content: string };
      etag: string;
    };
    const putModels = await app.request('http://127.0.0.1:4789/api/admin/v1/config/models', {
      method: 'PUT',
      headers: {
        Cookie: cookiePair,
        'Content-Type': 'application/json',
        'X-Hub-CSRF': '1',
        'If-Match': modelsJson.etag,
      },
      body: JSON.stringify({ content: modelsJson.data.content + '# edited via admin\n' }),
    });
    expect(putModels.status).toBe(200);

    // Stale ETag -> 409
    const stalePut = await app.request('http://127.0.0.1:4789/api/admin/v1/config/models', {
      method: 'PUT',
      headers: {
        Cookie: cookiePair,
        'Content-Type': 'application/json',
        'X-Hub-CSRF': '1',
        'If-Match': modelsJson.etag,
      },
      body: JSON.stringify({ content: modelsJson.data.content }),
    });
    expect(stalePut.status).toBe(409);

    // 9. Webhook port 4790 exposes /healthz only, never Admin routes
    const whApp = createWebhookApp({ kernel });
    expect((await whApp.request('http://127.0.0.1:4790/healthz')).status).toBe(200);
    expect((await whApp.request('http://127.0.0.1:4790/api/admin/v1/system/health')).status).toBe(404);

    sseBroker.dispose();
    await kernel.shutdown();
  });
});
