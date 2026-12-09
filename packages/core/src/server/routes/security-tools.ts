import { Hono } from 'hono';
import { z } from 'zod';
import type { PowerKernel } from '../../kernel/power-kernel.js';
import { WorktreesDao } from '../../db/index.js';
import { GenericWebhookPipeline } from '../../modules/source-webhook-generic/pipeline.js';
import { WorktreeManager } from '../../modules/tools-worktree/manager.js';
import { PolicyGuard } from '../../security/policy-guard.js';
import { SecretRedactor } from '../../security/redactor.js';
import { runSeatbeltSelfTest } from '../../security/seatbelt-selftest.js';
import { pruneWebhookPayload } from '../../webhook/semantic-router.js';
import { WebhookSourceConfigSchema } from '../../webhook/source-loader.js';

const PolicyEvaluateBodySchema = z.object({
  kind: z.enum(['shell', 'read_file', 'write_file']),
  target: z.string().min(1),
  cwd: z.string().optional(),
  tainted: z.boolean().optional(),
});

const WebhookDryRunBodySchema = z.object({
  source: z.string().min(1).default('github'),
  headers: z.record(z.string(), z.string()).default({}),
  rawBody: z.string().default('{}'),
});

const WorktreeCleanupBodySchema = z.object({
  forceDeleteConfirmed: z.boolean().default(false),
});

export function createSecurityToolsRoutes(deps: { kernel: PowerKernel }): {
  securityApp: Hono;
  policyApp: Hono;
  webhooksApp: Hono;
  worktreesApp: Hono;
} {
  const securityApp = new Hono();
  securityApp.post('/seatbelt-selftest', async (c) => {
    const report = await runSeatbeltSelfTest(deps.kernel.ctx.paths.sandboxDir);
    return c.json({ ok: true, data: report, serverTimeMs: Date.now() });
  });

  const policyApp = new Hono();
  policyApp.post('/evaluate', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = PolicyEvaluateBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          ok: false,
          error: {
            code: 'CFG_VALIDATION_FAILED',
            message: parsed.error.issues.map((i) => i.message).join('; '),
            retryable: false,
          },
          serverTimeMs: Date.now(),
        },
        400,
      );
    }

    const guard = new PolicyGuard(deps.kernel.ctx.configBus.getPolicyConfig());
    const { kind, target, cwd, tainted } = parsed.data;
    const evaluation =
      kind === 'shell'
        ? guard.evaluateShellCommand(target, {
            ...(cwd ? { cwd } : {}),
            ...(tainted !== undefined ? { tainted } : {}),
          })
        : kind === 'read_file'
          ? guard.evaluateReadFile(target, {
              ...(cwd ? { cwd } : {}),
              ...(tainted !== undefined ? { tainted } : {}),
            })
          : guard.evaluateWriteFile(target, { ...(cwd ? { cwd } : {}) });

    return c.json({ ok: true, data: evaluation, serverTimeMs: Date.now() });
  });

  const webhooksApp = new Hono();
  webhooksApp.post('/dry-run', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = WebhookDryRunBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        {
          ok: false,
          error: {
            code: 'CFG_VALIDATION_FAILED',
            message: 'Invalid dry-run webhook payload',
            retryable: false,
          },
          serverTimeMs: Date.now(),
        },
        400,
      );
    }

    const normalizedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.data.headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }

    const sourceConfig = WebhookSourceConfigSchema.parse({
      source: parsed.data.source,
      auth: { type: 'none' },
    });

    const pipeline = new GenericWebhookPipeline({
      config: sourceConfig,
      dryRun: true,
    });

    const result = pipeline.run({
      envelopeId: `dryrun_${Date.now()}`,
      source: parsed.data.source,
      receivedAtMs: Date.now(),
      headers: normalizedHeaders,
      rawBody: parsed.data.rawBody,
      pathTokenVerified: true,
    });

    let prunedPreview: unknown = null;
    try {
      prunedPreview = pruneWebhookPayload(JSON.parse(parsed.data.rawBody));
    } catch {
      prunedPreview = parsed.data.rawBody.slice(0, 500);
    }

    return c.json({
      ok: true,
      data: {
        ...result,
        prunedPreview,
        sideEffects: 'NONE (dry-run only)',
      },
      serverTimeMs: Date.now(),
    });
  });

  const worktreesApp = new Hono();
  worktreesApp.get('/', (c) => {
    const dao = new WorktreesDao(deps.kernel.ctx.db);
    return c.json({
      ok: true,
      data: { worktrees: dao.listAll(100) },
      serverTimeMs: Date.now(),
    });
  });

  worktreesApp.post('/:runId/cleanup', async (c) => {
    const runId = c.req.param('runId');
    const body = await c.req.json().catch(() => ({}));
    const parsed = WorktreeCleanupBodySchema.safeParse(body);
    const forceDeleteConfirmed = parsed.success ? parsed.data.forceDeleteConfirmed : false;

    const dao = new WorktreesDao(deps.kernel.ctx.db);
    const manager = new WorktreeManager({
      hubRoot: deps.kernel.ctx.paths.root,
      worktreesDao: dao,
      redactor: new SecretRedactor(() => deps.kernel.ctx.keychain.getLoadedSecretValues()),
    });

    const gc = await manager.gcWorktrees({
      runIds: [runId],
      forceDeleteConfirmed,
    });

    return c.json({ ok: true, data: gc, serverTimeMs: Date.now() });
  });

  return { securityApp, policyApp, webhooksApp, worktreesApp };
}
