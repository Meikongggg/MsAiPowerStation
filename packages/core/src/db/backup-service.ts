import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { SqliteDb } from './connection.js';

export interface BackupRunResult {
  ok: boolean;
  skippedLowDisk: boolean;
  backupPath?: string;
  prunedFiles: string[];
  quickCheck?: string;
  reason?: string;
}

function formatYyyymmdd(tsMs: number): string {
  const d = new Date(tsMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

function getAvailableDiskBytes(targetDir: string): number {
  try {
    const stat = fs.statfsSync(targetDir);
    return stat.bavail * stat.bsize;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

/**
 * FR-RES-03 SQLite 每日无锁热备（VACUUM INTO + 0600 + quick_check + 7 份滚动保留）
 */
export class SqliteBackupService {
  runDailyBackup(opts: {
    db: SqliteDb;
    dbPath: string;
    backupsDir: string;
    nowMs?: number;
    keepCount?: number;
    freeDiskBytesProvider?: (dir: string) => number;
  }): BackupRunResult {
    const nowMs = opts.nowMs ?? Date.now();
    const keepCount = Math.max(1, opts.keepCount ?? 7);
    fs.mkdirSync(opts.backupsDir, { recursive: true, mode: 0o700 });

    const dbSize = fs.existsSync(opts.dbPath) ? fs.statSync(opts.dbPath).size : 0;
    const freeBytes = (opts.freeDiskBytesProvider ?? getAvailableDiskBytes)(opts.backupsDir);
    if (dbSize > 0 && freeBytes < dbSize * 2) {
      return {
        ok: false,
        skippedLowDisk: true,
        prunedFiles: [],
        reason: `Insufficient free disk space (${freeBytes} bytes < 2x DB size ${dbSize * 2} bytes)`,
      };
    }

    const fileName = `hub-${formatYyyymmdd(nowMs)}.db`;
    const finalPath = path.join(opts.backupsDir, fileName);
    const tmpPath = path.join(opts.backupsDir, `.${fileName}.tmp.${process.pid}`);
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);

    const escapedTmp = tmpPath.replace(/'/g, "''");
    opts.db.exec(`VACUUM INTO '${escapedTmp}'`);
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, finalPath);

    // Verify snapshot integrity with PRAGMA quick_check
    const checkDb = new Database(finalPath, { readonly: true });
    let quickCheck = 'error';
    try {
      const row = checkDb.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
      quickCheck = row?.quick_check ?? 'error';
    } finally {
      checkDb.close();
    }

    // Prune older hub-YYYYMMDD.db snapshots keeping latest `keepCount`
    const allBackups = fs
      .readdirSync(opts.backupsDir)
      .filter((f) => /^hub-\d{8}\.db$/.test(f))
      .sort(); // chronological ascending by YYYYMMDD

    const prunedFiles: string[] = [];
    while (allBackups.length > keepCount) {
      const oldest = allBackups.shift()!;
      const fullOld = path.join(opts.backupsDir, oldest);
      fs.unlinkSync(fullOld);
      prunedFiles.push(oldest);
    }

    return {
      ok: quickCheck === 'ok',
      skippedLowDisk: false,
      backupPath: finalPath,
      prunedFiles,
      quickCheck,
    };
  }
}
