import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { openHubDatabase, runMigrations } from '../db/index.js';
import { CronHeartbeatScheduler } from './cron-heartbeat.js';
import { CronRuntime, matchesCron } from './cron-runtime.js';

describe('CronRuntime', () => {
  it('matches local cron fields and claims each minute once across restart, respecting kill switch', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-cron-runtime-'));
    const db = openHubDatabase(path.join(dir, 'hub.db'));
    runMigrations(db);
    try {
      const now = new Date(2026, 11, 9, 9, 0, 0).getTime();
      expect(matchesCron('0 9 * * *', new Date(now))).toBe(true);
      expect(matchesCron('1 9 * * *', new Date(now))).toBe(false);
      expect(matchesCron('*/30 9 * * *', new Date(now))).toBe(true);
      expect(matchesCron('60 9 * * *', new Date(now))).toBe(false);
      let calls = 0;
      let halted = true;
      const scheduler = new CronHeartbeatScheduler(db, { runner: async () => { calls += 1; return { status: 'OK', summary: 'done' }; } });
      scheduler.upsertJob({ jobId: 'brief', name: '早报', jobType: 'cron', cronExpr: '0 9 * * *', promptOrCheck: 'check', enabled: true });
      expect(() => scheduler.upsertJob({ jobId: 'bad', name: '无效', jobType: 'cron', cronExpr: '60 9 * * *', promptOrCheck: 'check', enabled: true })).toThrow(/Invalid cron expression/);
      const runtime = new CronRuntime(scheduler, db, () => halted, () => { throw new Error('unexpected error'); });
      await runtime.tick(now);
      expect(calls).toBe(0);
      halted = false;
      await runtime.tick(now);
      expect(calls).toBe(1);
      await runtime.tick(now);
      const restarted = new CronRuntime(scheduler, db, () => false, () => { throw new Error('unexpected error'); });
      await restarted.tick(now + 10_000);
      expect(calls).toBe(1);
      await restarted.tick(now + 60_000);
      expect(calls).toBe(1);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
