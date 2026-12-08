import { Hono } from 'hono';
import { formatShortId } from '@powerstation/shared';
import type { TaskManager } from '../../agent/task-manager.js';
import type { PowerKernel } from '../../kernel/power-kernel.js';

export function createTaskRoutes(deps: { kernel: PowerKernel; taskManager: TaskManager }): Hono {
  const app = new Hono();

  app.get('/', (c) => {
    const sessions = deps.kernel.ctx.daos.sessions.listSessions(50).map((s) => ({
      ...s,
      short_id_label: formatShortId(s.short_id),
    }));
    const runs = deps.kernel.ctx.daos.sessions.listTaskRuns(50);
    const activeRunIds = deps.taskManager.listActiveRunIds();
    return c.json({
      ok: true,
      data: { sessions, runs, activeRunIds },
      serverTimeMs: Date.now(),
    });
  });

  app.get('/:sessionId', (c) => {
    const sessionId = decodeURIComponent(c.req.param('sessionId'));
    const session = deps.kernel.ctx.daos.sessions.getById(sessionId);
    if (!session) {
      return c.json(
        {
          ok: false,
          error: { code: 'AR_ARTIFACT_NOT_FOUND', message: `Session "${sessionId}" not found`, retryable: false },
          serverTimeMs: Date.now(),
        },
        404,
      );
    }
    const messages = deps.kernel.ctx.daos.sessions.listActiveMessages(sessionId);
    const runs = deps.kernel.ctx.daos.sessions
      .listTaskRuns(50)
      .filter((r) => r.session_id === sessionId);
    const requestedRunId = c.req.query('runId');
    const targetRun = requestedRunId
      ? runs.find((r) => r.run_id === requestedRunId) ?? runs[0]
      : runs[0];
    const flightEntries = targetRun
      ? deps.kernel.ctx.flightRecorder.readEntries(targetRun.run_id)
      : [];

    return c.json({
      ok: true,
      data: {
        session,
        messages,
        runs,
        selectedRunId: targetRun?.run_id ?? null,
        flightEntries,
      },
      serverTimeMs: Date.now(),
    });
  });

  app.post('/:sessionId/actions', async (c) => {
    const sessionId = decodeURIComponent(c.req.param('sessionId'));
    const body = (await c.req.json().catch(() => ({}))) as {
      action?: string;
      text?: string;
      modelAlias?: string;
    };

    if (body.action === 'stop') {
      const stopped = deps.taskManager.stopTask(sessionId);
      return c.json({ ok: true, data: { stopped }, serverTimeMs: Date.now() });
    }

    if (body.action === 'archive') {
      deps.kernel.ctx.daos.sessions.updateStatus(sessionId, 'ARCHIVED');
      return c.json({ ok: true, data: { archived: true }, serverTimeMs: Date.now() });
    }

    if (body.action === 'send_instruction' && body.text?.trim()) {
      const { runId } = deps.taskManager.startTask({
        sessionId,
        userText: body.text.trim(),
        triggerSource: 'admin_ui',
        ...(body.modelAlias ? { overrideAlias: body.modelAlias } : {}),
      });
      return c.json({ ok: true, data: { runId }, serverTimeMs: Date.now() });
    }

    return c.json(
      {
        ok: false,
        error: { code: 'CFG_VALIDATION_FAILED', message: `Unsupported task action "${body.action}"`, retryable: false },
        serverTimeMs: Date.now(),
      },
      400,
    );
  });

  return app;
}
