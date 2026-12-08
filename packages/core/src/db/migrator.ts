import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HubError } from '@powerstation/shared';
import type { SqliteDb } from './connection.js';

interface AppliedMigrationRow {
  version: number;
  name: string;
  checksum_sha256: string;
  applied_at_ms: number;
}

function resolveDefaultMigrationsDir(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const localDir = path.join(currentDir, 'migrations');
  if (fs.existsSync(localDir)) return localDir;
  // When running compiled JS from dist/db/migrator.js, fall back to src/db/migrations
  const srcFallback = path.resolve(currentDir, '../../src/db/migrations');
  if (fs.existsSync(srcFallback)) return srcFallback;
  throw new HubError('SYS_INTERNAL_ERROR', `Migrations directory not found near ${currentDir}`, 500);
}

/**
 * DB-002 版本化迁移器：
 * - 创建 schema_migrations 表
 * - 校验已应用脚本 SHA-256（禁止篡改已执行迁移文件）
 * - 单事务按序幂等应用未执行脚本
 */
export function runMigrations(db: SqliteDb, migrationsDir?: string): number[] {
  const dir = migrationsDir ?? resolveDefaultMigrationsDir();

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version         INTEGER PRIMARY KEY,
      name            TEXT NOT NULL,
      checksum_sha256 TEXT NOT NULL,
      applied_at_ms   INTEGER NOT NULL
    );
  `);

  const appliedRows = db
    .prepare('SELECT version, name, checksum_sha256, applied_at_ms FROM schema_migrations ORDER BY version ASC')
    .all() as AppliedMigrationRow[];

  const appliedMap = new Map<number, AppliedMigrationRow>(
    appliedRows.map((row) => [row.version, row]),
  );

  const files = fs
    .readdirSync(dir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort();

  const newlyApplied: number[] = [];

  for (const file of files) {
    const versionStr = file.slice(0, 4);
    const version = Number.parseInt(versionStr, 10);
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    const checksum = crypto.createHash('sha256').update(sql).digest('hex');

    const existing = appliedMap.get(version);
    if (existing) {
      if (existing.checksum_sha256 !== checksum) {
        throw new HubError(
          'SYS_INTERNAL_ERROR',
          `Migration checksum mismatch for ${file}: expected ${existing.checksum_sha256}, got ${checksum}`,
          500,
        );
      }
      continue;
    }

    const applyTx = db.transaction(() => {
      db.exec(sql);
      db.prepare(
        'INSERT INTO schema_migrations (version, name, checksum_sha256, applied_at_ms) VALUES (?, ?, ?, ?)',
      ).run(version, file, checksum, Date.now());
    });
    applyTx();
    newlyApplied.push(version);
  }

  return newlyApplied;
}
