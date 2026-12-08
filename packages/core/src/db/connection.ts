import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export type SqliteDb = Database.Database;

/**
 * DB-001 打开 SQLite 连接并强制执行 6 条必选 PRAGMA。
 * 若为磁盘路径，自动确保目录 0700 且数据库文件 0600。
 */
export function openHubDatabase(dbPath: string): SqliteDb {
  const isMemory = dbPath === ':memory:';
  if (!isMemory) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  }

  const db = new Database(dbPath);

  // DB-001 必执行 PRAGMA
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('temp_store = MEMORY');
  db.pragma('cache_size = -32000');

  if (!isMemory && fs.existsSync(dbPath)) {
    try {
      fs.chmodSync(dbPath, 0o600);
    } catch {
      // ignore chmod errors on special fs
    }
  }

  return db;
}

export function runInTransaction<T>(db: SqliteDb, fn: () => T): T {
  const tx = db.transaction(fn);
  return tx();
}
