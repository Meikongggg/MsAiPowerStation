import { serve, type ServerType } from '@hono/node-server';
import { Hono } from 'hono';
import type { PowerKernel } from '../kernel/power-kernel.js';

/**
 * ARCH-SEC-01 公网回调物理隔离端口（127.0.0.1:4790）：
 * 仅暴露 /healthz、/hooks/* 与未来 http_callback 渠道回调，绝不暴露任何 Admin 管理接口。
 */
export function createWebhookApp(deps: { kernel: PowerKernel }): Hono {
  const app = new Hono();

  app.get('/healthz', (c) => {
    return c.json({ ok: true, port: 'webhook', tsMs: Date.now() });
  });

  app.post('/hooks/:source', async (c) => {
    const source = c.req.param('source');
    const adapter = deps.kernel.ctx.registry.getEventSource(source);
    if (!adapter) {
      return c.json({ ok: false, error: `EventSource "${source}" not enabled` }, 404);
    }
    return c.json({ accepted: true, source }, 202);
  });

  return app;
}

export function startWebhookServer(deps: { kernel: PowerKernel; webhookPort?: number }): {
  server: ServerType;
  close: () => Promise<void>;
} {
  const port = deps.webhookPort ?? 4790;
  const app = createWebhookApp(deps);
  const server = serve({
    fetch: app.fetch,
    hostname: '127.0.0.1',
    port,
  });

  return {
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
