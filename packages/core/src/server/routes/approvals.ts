import { Hono } from 'hono';
import { ApprovalStatusSchema, HubError } from '@powerstation/shared';
import type { PowerKernel } from '../../kernel/power-kernel.js';
import type { ApprovalService } from '../../security/approval-service.js';

export function createApprovalRoutes(deps: {
  kernel: PowerKernel;
  approvalService: ApprovalService;
}): Hono {
  const app = new Hono();

  app.get('/', (c) => {
    const statusParam = c.req.query('status');
    const parsedStatus = statusParam ? ApprovalStatusSchema.safeParse(statusParam) : null;
    const rows = deps.kernel.ctx.daos.approvals.list(
      parsedStatus?.success ? parsedStatus.data : undefined,
      100,
    );
    return c.json({ ok: true, data: { approvals: rows }, serverTimeMs: Date.now() });
  });

  app.post('/:id/decide', async (c) => {
    const approvalId = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as {
      decision?: 'approve' | 'revise' | 'reject';
      operatorInstruction?: string;
    };

    if (body.decision !== 'approve' && body.decision !== 'revise' && body.decision !== 'reject') {
      return c.json(
        {
          ok: false,
          error: { code: 'CFG_VALIDATION_FAILED', message: 'Invalid decision', retryable: false },
          serverTimeMs: Date.now(),
        },
        400,
      );
    }

    try {
      const updated = await deps.approvalService.decide({
        approvalId,
        decision: body.decision,
        source: 'web_console',
        operatorId: 'local_admin',
        ...(body.operatorInstruction !== undefined
          ? { operatorInstruction: body.operatorInstruction }
          : {}),
      });
      return c.json({ ok: true, data: updated, serverTimeMs: Date.now() });
    } catch (err) {
      if (err instanceof HubError) {
        return c.json(
          { ok: false, error: err.toApiErrorBody(), serverTimeMs: Date.now() },
          err.httpStatus as 400 | 403 | 404 | 409 | 410 | 500,
        );
      }
      throw err;
    }
  });

  return app;
}
