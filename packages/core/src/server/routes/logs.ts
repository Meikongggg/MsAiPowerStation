import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { PowerKernel } from '../../kernel/power-kernel.js';

export function createLogRoutes(deps: { kernel: PowerKernel }): Hono {
  const app = new Hono();

  app.get('/stream', (c) => {
    const moduleFilter = c.req.query('module');
    const levelFilter = c.req.query('level');

    return streamSSE(c, async (stream) => {
      const unsub = deps.kernel.ctx.logger.subscribe((record) => {
        if (moduleFilter && record.module_id !== moduleFilter) return;
        if (levelFilter && record.level !== levelFilter) return;
        void stream.writeSSE({
          event: 'log',
          data: JSON.stringify(record),
        });
      });

      const keepAlive = setInterval(() => {
        void stream.writeSSE({ event: 'keepalive', data: String(Date.now()) });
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

  app.post('/debug', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      moduleId?: string;
      ttlSec?: number;
      enabled?: boolean;
    };
    if (!body.moduleId) {
      return c.json(
        {
          ok: false,
          error: { code: 'CFG_VALIDATION_FAILED', message: 'Missing moduleId', retryable: false },
          serverTimeMs: Date.now(),
        },
        400,
      );
    }

    if (body.enabled === false) {
      deps.kernel.ctx.logger.disableModuleDebug(body.moduleId);
      return c.json({
        ok: true,
        data: { activeDebugs: deps.kernel.ctx.logger.getActiveModuleDebugs() },
        serverTimeMs: Date.now(),
      });
    }

    const entry = deps.kernel.ctx.logger.enableModuleDebug(body.moduleId, body.ttlSec ?? 900);
    return c.json({
      ok: true,
      data: { entry, activeDebugs: deps.kernel.ctx.logger.getActiveModuleDebugs() },
      serverTimeMs: Date.now(),
    });
  });

  return app;
}
