import path from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import type { PowerKernel } from '../../kernel/power-kernel.js';
import { MemoryService } from '../../memory/memory-service.js';
import { exportDiagnosticsBundle } from '../../observability/diagnostics-bundle.js';
import { SecretRedactor } from '../../security/redactor.js';
import { SkillManager } from '../../skills/skill-manager.js';

const AddMemoryBodySchema = z.object({
  scope: z.enum(['global', 'project']).default('global'),
  sourceType: z.enum(['user_preference', 'verified_root_cause', 'architecture_constraint']),
  category: z.enum(['lesson', 'pitfall', 'convention', 'fact', 'preference']).default('lesson'),
  title: z.string().min(1),
  content: z.string().min(1),
  tags: z.array(z.string()).default([]),
});

const ExportDiagBodySchema = z.object({
  runIds: z.array(z.string()).default([]),
});

export function createKnowledgeRoutes(deps: { kernel: PowerKernel }): {
  skillsApp: Hono;
  memoryApp: Hono;
  diagnosticsApp: Hono;
} {
  const skillsDir = path.join(deps.kernel.ctx.paths.root, 'skills');
  let skillMgr: SkillManager | null = null;
  const getSkillMgr = (): SkillManager => {
    if (!skillMgr) {
      skillMgr = new SkillManager(skillsDir, deps.kernel.ctx.db);
      skillMgr.ensureBuiltins();
    }
    return skillMgr;
  };

  const memorySvc = new MemoryService(deps.kernel.ctx.db);

  const skillsApp = new Hono();
  skillsApp.get('/', (c) => {
    return c.json({
      ok: true,
      data: { skills: getSkillMgr().listSkills() },
      serverTimeMs: Date.now(),
    });
  });

  const memoryApp = new Hono();
  memoryApp.get('/fts', (c) => {
    const q = c.req.query('q') ?? '';
    const items = q.trim() ? memorySvc.search(q, { limit: 30 }) : memorySvc.listAll(30);
    return c.json({
      ok: true,
      data: { items },
      serverTimeMs: Date.now(),
    });
  });

  memoryApp.post('/fts', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = AddMemoryBodySchema.safeParse(body);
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
        422,
      );
    }
    const created = memorySvc.addMemory(parsed.data);
    return c.json({ ok: true, data: { item: created }, serverTimeMs: Date.now() }, 201);
  });

  memoryApp.delete('/fts/:id', (c) => {
    const id = Number(c.req.param('id'));
    const deleted = Number.isInteger(id) ? memorySvc.deleteById(id) : false;
    return c.json({ ok: true, data: { deleted }, serverTimeMs: Date.now() });
  });

  const diagnosticsApp = new Hono();
  diagnosticsApp.post('/bundle', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = ExportDiagBodySchema.safeParse(body);
    const runIds = parsed.success ? parsed.data.runIds : [];

    const outDir = path.join(deps.kernel.ctx.paths.root, 'diagnostics');
    const redactor = new SecretRedactor(() => deps.kernel.ctx.keychain.getLoadedSecretValues());
    const exported = exportDiagnosticsBundle({
      outputRootDir: outDir,
      hubLogPath: deps.kernel.ctx.paths.hubLogPath,
      runsDir: deps.kernel.ctx.paths.runsDir,
      runIds,
      redactor,
    });

    return c.json({
      ok: true,
      data: {
        bundleDir: exported.bundleDir,
        manifest: exported.manifest,
      },
      serverTimeMs: Date.now(),
    });
  });

  return { skillsApp, memoryApp, diagnosticsApp };
}
