import fs from 'node:fs';
import YAML from 'yaml';
import { z } from 'zod';
import type { SqliteDb } from '../db/index.js';
import { parseCron } from './cron-expression.js';

export const CronJobSpecSchema = z.object({
  jobId: z.string().min(1),
  name: z.string().min(1),
  jobType: z.enum(['cron', 'heartbeat']).default('cron'),
  cronExpr: z.string().min(1),
  projectId: z.string().nullable().optional(),
  promptOrCheck: z.string().min(1),
  enabled: z.boolean().default(true),
});
export type CronJobSpec = z.infer<typeof CronJobSpecSchema>;

const CronFileSchema = z.object({
  jobs: z.array(CronJobSpecSchema).default([]),
});

export interface CronTriggerResult {
  jobId: string;
  executed: boolean;
  dryRun: boolean;
  status: 'OK' | 'SKIPPED_NO_ANOMALY' | 'ERROR';
  summary: string;
  skippedReason?: string;
}

export type CronJobRunner = (
  job: CronJobSpec,
  opts: { dryRun: boolean },
) => Promise<{ status: 'OK' | 'SKIPPED_NO_ANOMALY' | 'ERROR'; summary: string }>;

/**
 * 解析 HEARTBEAT.md 中的巡检清单行（`- [ ] ...` 或 `- ...`）
 */
export function parseHeartbeatMarkdown(markdown: string): string[] {
  return markdown
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^-\s+(?:\[[ xX]\]\s+)?\S+/.test(line))
    .map((line) => line.replace(/^-\s+(?:\[[ xX]\]\s+)?/, '').trim());
}

/**
 * FR-UI-07 / FR-RES-01 定时巡检与 HEARTBEAT 调度器：
 * - 加载 cron.yaml 与 HEARTBEAT.md 并同步至 SQLite `cron_jobs`
 * - 支持 `dryRun: true` 零外部副作用试跑
 * - 全局 Kill Switch 激活时自动跳过调度
 */
export class CronHeartbeatScheduler {
  private readonly jobs = new Map<string, CronJobSpec>();

  constructor(
    private readonly db: SqliteDb,
    private readonly opts?: {
      runner?: CronJobRunner;
      deliverNotification?: (job: CronJobSpec, summary: string) => Promise<void>;
    },
  ) {}

  loadFromFiles(paths: { cronYamlPath?: string; heartbeatMdPath?: string }): CronJobSpec[] {
    this.jobs.clear();

    if (paths.cronYamlPath && fs.existsSync(paths.cronYamlPath)) {
      const raw = fs.readFileSync(paths.cronYamlPath, 'utf8');
      const parsed = CronFileSchema.parse(YAML.parse(raw) ?? {});
      for (const job of parsed.jobs) {
        this.upsertJob(job);
      }
    }

    if (paths.heartbeatMdPath && fs.existsSync(paths.heartbeatMdPath)) {
      const md = fs.readFileSync(paths.heartbeatMdPath, 'utf8');
      const checks = parseHeartbeatMarkdown(md);
      if (checks.length > 0) {
        this.upsertJob({
          jobId: 'heartbeat:default',
          name: 'HEARTBEAT 主动巡检',
          jobType: 'heartbeat',
          cronExpr: '*/30 * * * *',
          promptOrCheck: checks.join('\n'),
          enabled: true,
        });
      }
    }

    return this.listJobs();
  }

  upsertJob(job: CronJobSpec): void {
    const validated = CronJobSpecSchema.parse(job);
    if (!parseCron(validated.cronExpr)) throw new Error(`Invalid cron expression for job ${validated.jobId}`);
    this.jobs.set(validated.jobId, validated);
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO cron_jobs
          (job_id, name, job_type, cron_expr, project_id, prompt_or_check, enabled, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET
           name = excluded.name,
           job_type = excluded.job_type,
           cron_expr = excluded.cron_expr,
           project_id = excluded.project_id,
           prompt_or_check = excluded.prompt_or_check,
           enabled = excluded.enabled,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        validated.jobId,
        validated.name,
        validated.jobType,
        validated.cronExpr,
        validated.projectId ?? null,
        validated.promptOrCheck,
        validated.enabled ? 1 : 0,
        now,
        now,
      );
  }

  listJobs(): CronJobSpec[] {
    return Array.from(this.jobs.values());
  }

  async triggerJob(
    jobId: string,
    opts?: { dryRun?: boolean; killSwitchActive?: boolean },
  ): Promise<CronTriggerResult> {
    const dryRun = Boolean(opts?.dryRun);
    if (opts?.killSwitchActive) {
      return {
        jobId,
        executed: false,
        dryRun,
        status: 'SKIPPED_NO_ANOMALY',
        summary: '全局急停已激活，已跳过定时巡检调度',
        skippedReason: 'KILL_SWITCH_ACTIVE',
      };
    }

    const job = this.jobs.get(jobId);
    if (!job) {
      return {
        jobId,
        executed: false,
        dryRun,
        status: 'ERROR',
        summary: `未找到定时任务：${jobId}`,
      };
    }

    const runner: CronJobRunner =
      this.opts?.runner ??
      (async (j, rOpts) => ({
        status: 'OK',
        summary: `${rOpts.dryRun ? '[试跑] ' : ''}已完成巡检：${j.name}`,
      }));

    const outcome = await runner(job, { dryRun });

    if (!dryRun) {
      const now = Date.now();
      this.db
        .prepare(
          `UPDATE cron_jobs SET last_run_at_ms = ?, last_status = ?, last_summary = ?, updated_at_ms = ? WHERE job_id = ?`,
        )
        .run(now, outcome.status, outcome.summary, now, job.jobId);

      if (outcome.status !== 'SKIPPED_NO_ANOMALY') {
        await this.opts?.deliverNotification?.(job, outcome.summary);
      }
    }

    return {
      jobId: job.jobId,
      executed: true,
      dryRun,
      status: outcome.status,
      summary: outcome.summary,
    };
  }
}
