import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openHubDatabase, runMigrations } from '../db/index.js';
import { CronHeartbeatScheduler, parseHeartbeatMarkdown } from './cron-heartbeat.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T4.4 Cron & HEARTBEAT.md scheduler', () => {
  it('loads cron.yaml & HEARTBEAT.md, supports zero-side-effect dryRun, and skips when kill switch is active', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-cron-test-'));
    tempDirs.push(dir);
    const db = openHubDatabase(path.join(dir, 'hub.db'));
    runMigrations(db);

    const cronPath = path.join(dir, 'cron.yaml');
    const hbPath = path.join(dir, 'HEARTBEAT.md');
    fs.writeFileSync(
      cronPath,
      `jobs:\n  - jobId: morning-brief\n    name: 每日早报\n    cronExpr: "0 9 * * *"\n    promptOrCheck: "汇总昨日 PR 与未闭环 Bug"\n`,
      'utf8',
    );
    fs.writeFileSync(hbPath, `# Heartbeat\n- [ ] 检查 SQLite 磁盘空间\n- 检查钉钉 Stream 在线态\n`, 'utf8');

    expect(parseHeartbeatMarkdown(fs.readFileSync(hbPath, 'utf8'))).toHaveLength(2);

    const delivered: string[] = [];
    const scheduler = new CronHeartbeatScheduler(db, {
      deliverNotification: async (job, summary) => {
        delivered.push(`${job.jobId}:${summary}`);
      },
    });

    const jobs = scheduler.loadFromFiles({ cronYamlPath: cronPath, heartbeatMdPath: hbPath });
    expect(jobs.map((j) => j.jobId)).toEqual(['morning-brief', 'heartbeat:default']);

    // Kill switch skips scheduling
    const blocked = await scheduler.triggerJob('morning-brief', { killSwitchActive: true });
    expect(blocked.executed).toBe(false);
    expect(blocked.skippedReason).toBe('KILL_SWITCH_ACTIVE');
    expect(delivered).toHaveLength(0);

    // dryRun runs probe without external notification
    const dry = await scheduler.triggerJob('morning-brief', { dryRun: true });
    expect(dry.executed).toBe(true);
    expect(dry.dryRun).toBe(true);
    expect(delivered).toHaveLength(0);

    // Normal execution delivers notification and updates cron_jobs
    const real = await scheduler.triggerJob('morning-brief');
    expect(real.executed).toBe(true);
    expect(real.status).toBe('OK');
    expect(delivered).toHaveLength(1);

    db.close();
  });
});
