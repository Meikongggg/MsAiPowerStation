import { Hono } from 'hono';
import { HubError } from '@powerstation/shared';
import type { PowerKernel } from '../../kernel/power-kernel.js';

export function createModuleRoutes(deps: { kernel: PowerKernel }): Hono {
  const app = new Hono();

  app.get('/', async (c) => {
    const registered = deps.kernel.getRegisteredModules();
    const statuses = await deps.kernel.collectModuleStatuses();
    const statusMap = new Map(statuses.map((s) => [s.moduleId, s]));

    const items = registered.map((r) => {
      const ext = deps.kernel.ctx.registry.getConsoleExtension(r.manifest.id);
      return {
        manifest: r.manifest,
        status: statusMap.get(r.manifest.id),
        hasDiagnostic: Boolean(ext?.runDiagnostic),
        sectionTitle: ext?.sectionTitle ?? r.manifest.name,
        uiMeta: ext?.getUiMeta() ?? r.manifest.uiMeta,
      };
    });

    return c.json({ ok: true, data: { modules: items }, serverTimeMs: Date.now() });
  });

  app.post('/:id/toggle', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { enabled?: boolean };
    if (typeof body.enabled !== 'boolean') {
      return c.json(
        {
          ok: false,
          error: { code: 'CFG_VALIDATION_FAILED', message: 'Missing boolean "enabled"', retryable: false },
          serverTimeMs: Date.now(),
        },
        400,
      );
    }

    try {
      await deps.kernel.toggleModule(id, body.enabled);
      return c.json({ ok: true, data: { moduleId: id, enabled: body.enabled }, serverTimeMs: Date.now() });
    } catch (err) {
      if (err instanceof HubError) {
        return c.json(
          { ok: false, error: err.toApiErrorBody(), serverTimeMs: Date.now() },
          err.httpStatus as 400 | 404 | 422 | 500,
        );
      }
      throw err;
    }
  });

  app.post('/:id/reload', async (c) => {
    const id = c.req.param('id');
    try {
      await deps.kernel.reloadModule(id, 'admin_ui_reload');
      return c.json({ ok: true, data: { moduleId: id, reloaded: true }, serverTimeMs: Date.now() });
    } catch (err) {
      if (err instanceof HubError) {
        return c.json(
          { ok: false, error: err.toApiErrorBody(), serverTimeMs: Date.now() },
          err.httpStatus as 400 | 404 | 500,
        );
      }
      throw err;
    }
  });

  app.post('/:id/diagnose', async (c) => {
    const id = c.req.param('id');
    const ext = deps.kernel.ctx.registry.getConsoleExtension(id);
    if (!ext?.runDiagnostic) {
      return c.json(
        {
          ok: true,
          data: { ok: true, steps: [{ name: 'Module status', ok: true, detail: 'No custom diagnostic registered' }] },
          serverTimeMs: Date.now(),
        },
      );
    }
    const result = await ext.runDiagnostic();
    return c.json({ ok: true, data: result, serverTimeMs: Date.now() });
  });

  return app;
}
