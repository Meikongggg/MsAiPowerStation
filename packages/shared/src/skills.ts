import { z } from 'zod';

export const SkillTriggersSchema = z.object({
  keywords: z.array(z.string().min(1)).default([]),
  events: z.array(z.string().min(1)).default([]),
  slash_command: z.string().regex(/^\/[a-z0-9-]+$/).optional(),
});
export type SkillTriggers = z.infer<typeof SkillTriggersSchema>;

export const SkillFrontmatterSchema = z
  .object({
    name: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(48),
    description: z.string().min(10).max(160),
    triggers: SkillTriggersSchema,
    scope: z.enum(['global', 'project']),
    project_id: z.string().min(1).nullable().optional(),
    required_mcps: z.array(z.string()).default([]),
    risk_override: z.record(z.string(), z.enum(['tier0', 'tier1', 'tier2'])).optional(),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    updated_at: z.string().datetime({ offset: true }),
  })
  .refine((d) => d.scope === 'global' || (d.scope === 'project' && !!d.project_id), {
    message: 'scope 为 project 时必须提供非空 project_id',
  });
export type SkillFrontmatter = z.infer<typeof SkillFrontmatterSchema>;

export interface LoadedSkill {
  meta: SkillFrontmatter;
  filePath: string;
  bodyMarkdown: string;
  contentHash: string;
}

export const SkillDraftProposalSchema = z.object({
  mode: z.enum(['CREATE', 'UPDATE']),
  targetPath: z.string(),
  meta: SkillFrontmatterSchema,
  unifiedDiff: z.string(),
  conflictWarnings: z.array(z.string()).default([]),
  sourceRunId: z.string(),
});
export type SkillDraftProposal = z.infer<typeof SkillDraftProposalSchema>;

/** Skill 运行态使用与淘汰指标（30 天零命中自动标 STALE 移出默认 L2 静态索引） */
export const SkillRuntimeMetricsSchema = z.object({
  skillId: z.string().min(1),
  scope: z.enum(['global', 'project']),
  hitCount: z.number().int().nonnegative().default(0),
  failCount: z.number().int().nonnegative().default(0),
  lastUsedAtMs: z.number().int().nullable(),
  status: z.enum(['ACTIVE', 'STALE']),
});
export type SkillRuntimeMetrics = z.infer<typeof SkillRuntimeMetricsSchema>;
