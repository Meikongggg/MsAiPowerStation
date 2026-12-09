import type { SqliteDb } from '../db/index.js';
import { CronHeartbeatScheduler } from './cron-heartbeat.js';
import { matchesCron } from './cron-expression.js';
export { matchesCron } from './cron-expression.js';

/** One local-minute tick per job; claims the minute before running to avoid restart duplicates. */
export class CronRuntime {
  private timer: NodeJS.Timeout | null = null;
  private readonly active = new Set<string>();
  private readonly inFlight = new Set<Promise<void>>();
  private stopped = false;

  constructor(
    private readonly scheduler: CronHeartbeatScheduler,
    private readonly db: SqliteDb,
    private readonly isHalted: () => boolean,
    private readonly onError: (jobId: string, error: unknown) => void,
  ) {}

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.scheduleTick();
    this.timer = setInterval(() => { this.scheduleTick(); }, 30_000);
    this.timer.unref?.();
  }

  private scheduleTick(): void {
    const pending = this.tick();
    this.inFlight.add(pending);
    void pending.then(
      () => { this.inFlight.delete(pending); },
      (error: unknown) => { this.inFlight.delete(pending); this.onError('runtime', error); },
    );
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async drain(): Promise<void> {
    await Promise.allSettled(this.inFlight);
  }

  async tick(nowMs = Date.now()): Promise<void> {
    if (this.stopped || this.isHalted()) return;
    const minute = Math.floor(nowMs / 60_000);
    const at = new Date(nowMs);
    for (const job of this.scheduler.listJobs()) {
      if (this.stopped || !job.enabled || !matchesCron(job.cronExpr, at) || this.active.has(job.jobId)) continue;
      const key = `cron:last-minute:${job.jobId}`;
      const previous = this.db.prepare('SELECT value_json FROM system_kv WHERE key = ?').get(key) as { value_json: string } | undefined;
      if (previous && JSON.parse(previous.value_json) === minute) continue;
      this.db.prepare(`INSERT INTO system_kv (key, value_json, updated_at_ms) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms`)
        .run(key, JSON.stringify(minute), nowMs);
      this.active.add(job.jobId);
      try {
        await this.scheduler.triggerJob(job.jobId, { killSwitchActive: this.isHalted() });
      } catch (error) {
        this.onError(job.jobId, error);
      } finally {
        this.active.delete(job.jobId);
      }
    }
  }
}
