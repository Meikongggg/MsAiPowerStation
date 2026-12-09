import fs from 'node:fs';
import path from 'node:path';
import { serve, type ServerType } from '@hono/node-server';
import { Hono } from 'hono';
import { setCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import type { AdminSseTopic } from '@powerstation/shared';
import type { TaskManager } from '../agent/task-manager.js';
import type { PowerKernel } from '../kernel/power-kernel.js';
import type { ApprovalService } from '../security/approval-service.js';
import type { SkillEvolutionService } from '../skills/evolution-service.js';
import type { CronHeartbeatScheduler } from '../scheduler/cron-heartbeat.js';
import { AdminAuthManager, createAdminSecurityMiddleware } from './auth-middleware.js';
import { createAnalyticsRoutes } from './routes/analytics.js';
import { createApprovalRoutes } from './routes/approvals.js';
import { createConfigAndSecretsRoutes } from './routes/config-git.js';
import { createHealthRoutes } from './routes/health.js';
import { createKnowledgeRoutes } from './routes/knowledge.js';
import { createLogRoutes } from './routes/logs.js';
import { createModuleRoutes } from './routes/modules.js';
import { createSecurityToolsRoutes } from './routes/security-tools.js';
import { createTaskRoutes } from './routes/tasks.js';
import { SseBroker } from './sse-broker.js';

export interface AdminServerDeps {
  kernel: PowerKernel;
  taskManager: TaskManager;
  approvalService: ApprovalService;
  skillEvolutionService?: SkillEvolutionService;
  cronScheduler?: CronHeartbeatScheduler;
  adminPort?: number;
  webDistDir?: string;
  requireSessionAuth?: boolean;
}

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export function createAdminApp(deps: AdminServerDeps): {
  app: Hono;
  auth: AdminAuthManager;
  sseBroker: SseBroker;
} {
  const adminPort = deps.adminPort ?? 4789;
  const auth = new AdminAuthManager(deps.kernel.ctx.paths.consoleTokenPath, adminPort, {
    ...(deps.requireSessionAuth !== undefined ? { requireSessionAuth: deps.requireSessionAuth } : {}),
  });
  const sseBroker = new SseBroker();
  sseBroker.attachEventBus(deps.kernel.ctx.eventBus);

  const app = new Hono();
  app.use('*', createAdminSecurityMiddleware(auth));

  // Bootstrap token -> HttpOnly; SameSite=Strict Cookie (U3)
  app.get('/auth/bootstrap', (c) => {
    const token = c.req.query('token');
    if (!token || token !== auth.bootstrapToken) {
      return c.json(
        {
          ok: false,
          error: { code: 'AUTH_UNAUTHORIZED', message: 'Invalid bootstrap token', retryable: false },
          serverTimeMs: Date.now(),
        },
        401,
      );
    }
    const sid = auth.issueSessionCookie();
    setCookie(c, 'hub_session', sid, {
      httpOnly: true,
      sameSite: 'Strict',
      path: '/',
      maxAge: 24 * 60 * 60,
    });
    return c.redirect('/', 302);
  });

  const api = new Hono();
  api.route('/system', createHealthRoutes({ kernel: deps.kernel, taskManager: deps.taskManager }));
  api.route('/tasks', createTaskRoutes({ kernel: deps.kernel, taskManager: deps.taskManager }));
  api.route('/approvals', createApprovalRoutes({ kernel: deps.kernel, approvalService: deps.approvalService }));
  api.route('/modules', createModuleRoutes({ kernel: deps.kernel }));

  const { configApp, secretsApp } = createConfigAndSecretsRoutes({ kernel: deps.kernel });
  api.route('/config', configApp);
  api.route('/secrets', secretsApp);
  api.route('/logs', createLogRoutes({ kernel: deps.kernel }));

  const { securityApp, policyApp, webhooksApp, worktreesApp } = createSecurityToolsRoutes({
    kernel: deps.kernel,
  });
  api.route('/security', securityApp);
  api.route('/policy', policyApp);
  api.route('/webhooks', webhooksApp);
  api.route('/worktrees', worktreesApp);

  api.route('/analytics', createAnalyticsRoutes({ kernel: deps.kernel }));
  const { skillsApp, memoryApp, diagnosticsApp } = createKnowledgeRoutes({ kernel: deps.kernel, ...(deps.skillEvolutionService ? { skillEvolutionService: deps.skillEvolutionService } : {}) });
  api.route('/skills', skillsApp);
  api.route('/memory', memoryApp);
  api.route('/diagnostics', diagnosticsApp);
  api.post('/cron/:jobId/trigger', async (c) => {
    if (!deps.cronScheduler) return c.json({ ok: false }, 503);
    const body = (await c.req.json().catch(() => ({}))) as { dryRun?: boolean };
    const result = await deps.cronScheduler.triggerJob(c.req.param('jobId'), {
      dryRun: body.dryRun !== false,
      killSwitchActive: deps.kernel.isKillSwitchActive() || deps.kernel.isSafeMode(),
    });
    return c.json({ ok: result.status !== 'ERROR', data: result, serverTimeMs: Date.now() });
  });

  // SSE business event stream with Last-Event-ID replay
  api.get('/events/stream', (c) => {
    const topicsParam = c.req.query('topics');
    const topics = topicsParam
      ? (topicsParam.split(',').filter(Boolean) as AdminSseTopic[])
      : undefined;
    const lastEventId = c.req.header('last-event-id');

    return streamSSE(c, async (stream) => {
      const unsub = sseBroker.subscribe(
        (env) => {
          void stream.writeSSE({
            id: env.id,
            data: JSON.stringify(env),
          });
        },
        { ...(topics ? { topics } : {}), lastEventId },
      );

      const keepAlive = setInterval(() => {
        void stream.write(': keepalive\n\n');
      }, 15_000);

      stream.onAbort(() => {
        clearInterval(keepAlive);
        unsub();
      });

      await new Promise<void>((resolve) => {
        stream.onAbort(() => resolve());
      });
    });
  });

  app.route('/api/admin/v1', api);

  // Static Web SPA hosting from packages/web/dist (FR-UI-01)
  if (deps.webDistDir && fs.existsSync(deps.webDistDir)) {
    const distRoot = path.resolve(deps.webDistDir);
    app.get('*', (c) => {
      const reqPath = c.req.path === '/' ? '/index.html' : c.req.path;
      const safeTarget = path.resolve(distRoot, '.' + reqPath);
      if (safeTarget.startsWith(distRoot) && fs.existsSync(safeTarget) && fs.statSync(safeTarget).isFile()) {
        const ext = path.extname(safeTarget);
        const body = fs.readFileSync(safeTarget);
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': MIME_MAP[ext] ?? 'application/octet-stream' },
        });
      }
      const indexHtml = path.join(distRoot, 'index.html');
      if (fs.existsSync(indexHtml)) {
        return c.html(fs.readFileSync(indexHtml, 'utf8'));
      }
      return c.text('Not Found', 404);
    });
  }

  return { app, auth, sseBroker };
}

export function startAdminServer(deps: AdminServerDeps): {
  server: ServerType;
  auth: AdminAuthManager;
  sseBroker: SseBroker;
  close: () => Promise<void>;
} {
  const port = deps.adminPort ?? 4789;
  const { app, auth, sseBroker } = createAdminApp(deps);
  // ARCH-SEC-01: STRICTLY bind 127.0.0.1, NEVER 0.0.0.0
  const server = serve({
    fetch: app.fetch,
    hostname: '127.0.0.1',
    port,
  });

  return {
    server,
    auth,
    sseBroker,
    close: () =>
      new Promise<void>((resolve) => {
        sseBroker.dispose();
        server.close(() => resolve());
      }),
  };
}
