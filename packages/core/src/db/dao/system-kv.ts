import type { SqliteDb } from '../connection.js';

export class SystemKvDao {
  constructor(private readonly db: SqliteDb) {}

  getJson<T>(key: string): T | undefined {
    const row = this.db
      .prepare('SELECT value_json FROM system_kv WHERE key = ?')
      .get(key) as { value_json: string } | undefined;
    if (!row) return undefined;
    return JSON.parse(row.value_json) as T;
  }

  setJson(key: string, value: unknown, nowMs = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO system_kv (key, value_json, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(key, JSON.stringify(value), nowMs);
  }

  delete(key: string): boolean {
    const res = this.db.prepare('DELETE FROM system_kv WHERE key = ?').run(key);
    return res.changes > 0;
  }
}

export interface OutboxRow {
  id: number;
  channel: 'dingtalk_card' | 'dingtalk_md' | 'feishu_card' | 'wecom_card' | 'channel_message' | 'webhook_ack';
  dedup_key: string | null;
  payload_json: string;
  status: 'PENDING' | 'SENT' | 'FAILED';
  retry_count: number;
  next_retry_ms: number;
  last_error: string | null;
  created_at_ms: number;
  sent_at_ms: number | null;
}

export class OutboxDao {
  constructor(private readonly db: SqliteDb) {}

  enqueue(params: {
    channel: OutboxRow['channel'];
    dedupKey?: string;
    payload: unknown;
    nowMs?: number;
  }): number | null {
    const now = params.nowMs ?? Date.now();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO outbox_messages
         (channel, dedup_key, payload_json, status, retry_count, next_retry_ms, created_at_ms)
         VALUES (?, ?, ?, 'PENDING', 0, ?, ?)`,
      )
      .run(params.channel, params.dedupKey ?? null, JSON.stringify(params.payload), now, now);
    return res.changes > 0 ? Number(res.lastInsertRowid) : null;
  }

  listDue(nowMs = Date.now(), limit = 20): OutboxRow[] {
    return this.db
      .prepare(
        `SELECT * FROM outbox_messages
         WHERE status = 'PENDING' AND next_retry_ms <= ?
         ORDER BY id ASC LIMIT ?`,
      )
      .all(nowMs, limit) as OutboxRow[];
  }

  countPending(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) as cnt FROM outbox_messages WHERE status = 'PENDING'")
      .get() as { cnt: number };
    return row.cnt;
  }

  markSent(id: number, nowMs = Date.now()): void {
    this.db
      .prepare("UPDATE outbox_messages SET status = 'SENT', sent_at_ms = ? WHERE id = ?")
      .run(nowMs, id);
  }

  markRetryOrFailed(id: number, error: string, maxRetries = 5, nowMs = Date.now()): void {
    const row = this.db
      .prepare('SELECT retry_count FROM outbox_messages WHERE id = ?')
      .get(id) as { retry_count: number } | undefined;
    if (!row) return;
    const nextRetryCount = row.retry_count + 1;
    if (nextRetryCount >= maxRetries) {
      this.db
        .prepare("UPDATE outbox_messages SET status = 'FAILED', retry_count = ?, last_error = ? WHERE id = ?")
        .run(nextRetryCount, error, id);
    } else {
      const backoffMs = Math.min(60_000, 1000 * 2 ** nextRetryCount);
      this.db
        .prepare(
          'UPDATE outbox_messages SET retry_count = ?, next_retry_ms = ?, last_error = ? WHERE id = ?',
        )
        .run(nextRetryCount, nowMs + backoffMs, error, id);
    }
  }
}
