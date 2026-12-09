import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openHubDatabase, runMigrations } from './index.js';
import { SqliteBackupService } from './backup-service.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T4.3 SQLite daily lock-free VACUUM INTO backup & 7-day rolling retention', () => {
  it('creates 0600 verified backup, prunes oldest beyond 7 snapshots, and skips on low disk space', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-backup-test-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'hub.db');
    const backupsDir = path.join(dir, 'backups');
    fs.mkdirSync(backupsDir, { recursive: true });

    const db = openHubDatabase(dbPath);
    runMigrations(db);

    // Seed 7 existing older backups
    for (let day = 1; day <= 7; day += 1) {
      fs.writeFileSync(path.join(backupsDir, `hub-2026120${day}.db`), 'old', 'utf8');
    }

    const svc = new SqliteBackupService();

    // Low disk space guard skips backup
    const skipped = svc.runDailyBackup({
      db,
      dbPath,
      backupsDir,
      freeDiskBytesProvider: () => 10,
    });
    expect(skipped.ok).toBe(false);
    expect(skipped.skippedLowDisk).toBe(true);

    // Normal run creates 8th backup and prunes oldest -> keeps exactly 7
    const res = svc.runDailyBackup({
      db,
      dbPath,
      backupsDir,
      nowMs: Date.UTC(2026, 11, 9),
      keepCount: 7,
    });
    expect(res.ok).toBe(true);
    expect(res.quickCheck).toBe('ok');
    expect(res.backupPath).toBe(path.join(backupsDir, 'hub-20261209.db'));
    expect(fs.statSync(res.backupPath!).mode & 0o777).toBe(0o600);
    expect(res.prunedFiles).toEqual(['hub-20261201.db']);

    const remaining = fs.readdirSync(backupsDir).filter((f) => /^hub-\d{8}\.db$/.test(f));
    expect(remaining).toHaveLength(7);

    db.close();
  });
});
