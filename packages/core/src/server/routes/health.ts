import { Hono } from 'hono';
import type { SystemHealthSnapshot } from '@powerstation/shared';
import type { TaskManager } from '../../agent/task-manager.js';
import type { PowerKernel } from '../../kernel/power-kernel.js';

export function createHealthRoutes(deps: { kernel: PowerKernel; taskManager: TaskManager }): Hono {
  const app = new Hono();

  app.get('/health', async (c) => {
    const modules = await deps.kernel.collectModuleStatuses();
    const dtMod = modules.find((m) => m.moduleId === 'channel-dingtalk');
    const dtStatus =
      dtMod?.health === 'HEALTHY'
        ? 'CONNECTED'
        : dtMod?.metrics?.['cardDegraded'] === true
          ? 'CARD_DEGRADED'
          : dtMod?.health === 'DEGRADED'
            ? 'RECONNECTING'
            : 'DISCONNECTED';

    const snapshot: SystemHealthSnapshot = {
      dingtalk: {
        status: dtStatus,
        outboxCount: deps.kernel.ctx.daos.outbox.countPending(),
      },
      cfEdgeBuffer: { status: 'SYNCED', depth: 0 },
      cli: {
        codex: { status: 'NOT_FOUND' },
        gemini: { status: 'NOT_FOUND' },
      },
      playwrightTb: { status: 'IDLE' },
      worktrees: { active: 0, pendingMerge: 0, prOpened: 0, orphanedDirty: 0 },
      killSwitchActive: deps.kernel.isKillSwitchActive(),
      safeModeActive: deps.kernel.isSafeMode(),
      offlineModeActive: deps.kernel.ctx.powerMonitor.isOffline(),
    };

    return c.json({
      ok: true,
      data: { snapshot, modules },
      serverTimeMs: Date.now(),
    });
  });

  app.post('/kill-switch', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { active?: boolean };
    const active = typeof body.active === 'boolean' ? body.active : true;
    const result = await deps.taskManager.setKillSwitch(active);
    return c.json({ ok: true, data: result, serverTimeMs: Date.now() });
  });

  app.post('/safe-mode/exit', (c) => {
    deps.kernel.clearSafeMode();
    return c.json({ ok: true, data: { safeModeActive: false }, serverTimeMs: Date.now() });
  });

  return app;
}
