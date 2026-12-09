import type { SqliteDb } from '../connection.js';

export type CliQuotaProvider = 'codex_cli' | 'gemini_cli';
export type CliQuotaWindowType = '5h_rolling' | 'daily' | 'weekly';
export type CliQuotaEventType =
  | 'RATE_LIMIT_429'
  | 'COOLDOWN_START'
  | 'COOLDOWN_END'
  | 'FAILOVER_TO_PEER'
  | 'PROBE_FAILED';

export interface CliQuotaSnapshotRow {
  provider: CliQuotaProvider;
  window_type: CliQuotaWindowType;
  used_requests: number;
  estimated_tokens: number;
  quota_pct: number | null;
  window_reset_at_ms: number | null;
  cooldown_until_ms: number | null;
  last_probe_at_ms: number;
  raw_status_text: string | null;
}

export interface CliQuotaEventRow {
  id: number;
  ts_ms: number;
  provider: CliQuotaProvider;
  event_type: CliQuotaEventType;
  peer_provider: string | null;
  detail: string | null;
}

export class CliQuotaDao {
  constructor(private readonly db: SqliteDb) {}

  getSnapshot(provider: CliQuotaProvider, windowType: CliQuotaWindowType): CliQuotaSnapshotRow | undefined {
    return this.db
      .prepare('SELECT * FROM cli_quota_snapshots WHERE provider = ? AND window_type = ?')
      .get(provider, windowType) as CliQuotaSnapshotRow | undefined;
  }

  listSnapshots(provider?: CliQuotaProvider): CliQuotaSnapshotRow[] {
    if (provider) {
      return this.db
        .prepare('SELECT * FROM cli_quota_snapshots WHERE provider = ? ORDER BY window_type ASC')
        .all(provider) as CliQuotaSnapshotRow[];
    }
    return this.db
      .prepare('SELECT * FROM cli_quota_snapshots ORDER BY provider ASC, window_type ASC')
      .all() as CliQuotaSnapshotRow[];
  }

  upsertSnapshot(params: {
    provider: CliQuotaProvider;
    windowType: CliQuotaWindowType;
    usedRequests?: number;
    estimatedTokens?: number;
    quotaPct?: number | null;
    windowResetAtMs?: number | null;
    cooldownUntilMs?: number | null;
    lastProbeAtMs?: number;
    rawStatusText?: string | null;
  }): void {
    const existing = this.getSnapshot(params.provider, params.windowType);
    const probeAt = params.quotaPct !== undefined
      ? (params.lastProbeAtMs ?? Date.now())
      : (existing?.last_probe_at_ms ?? 0);

    this.db
      .prepare(
        `INSERT INTO cli_quota_snapshots (
           provider, window_type, used_requests, estimated_tokens, quota_pct,
           window_reset_at_ms, cooldown_until_ms, last_probe_at_ms, raw_status_text
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider, window_type) DO UPDATE SET
           used_requests = excluded.used_requests,
           estimated_tokens = excluded.estimated_tokens,
           quota_pct = excluded.quota_pct,
           window_reset_at_ms = excluded.window_reset_at_ms,
           cooldown_until_ms = excluded.cooldown_until_ms,
           last_probe_at_ms = excluded.last_probe_at_ms,
           raw_status_text = excluded.raw_status_text`,
      )
      .run(
        params.provider,
        params.windowType,
        params.usedRequests ?? existing?.used_requests ?? 0,
        params.estimatedTokens ?? existing?.estimated_tokens ?? 0,
        params.quotaPct !== undefined ? params.quotaPct : (existing?.quota_pct ?? null),
        params.windowResetAtMs !== undefined
          ? params.windowResetAtMs
          : (existing?.window_reset_at_ms ?? null),
        params.cooldownUntilMs !== undefined
          ? params.cooldownUntilMs
          : (existing?.cooldown_until_ms ?? null),
        probeAt,
        params.rawStatusText !== undefined ? params.rawStatusText : (existing?.raw_status_text ?? null),
      );
  }

  incrementUsage(
    provider: CliQuotaProvider,
    windowType: CliQuotaWindowType,
    deltaTokens = 0,
    nowMs = Date.now(),
  ): void {
    const existing = this.getSnapshot(provider, windowType);
    this.upsertSnapshot({
      provider,
      windowType,
      usedRequests: (existing?.used_requests ?? 0) + 1,
      estimatedTokens: (existing?.estimated_tokens ?? 0) + Math.max(0, Math.round(deltaTokens)),
      lastProbeAtMs: nowMs,
    });
  }

  recordEvent(params: {
    provider: CliQuotaProvider;
    eventType: CliQuotaEventType;
    peerProvider?: string | null;
    detail?: string | null;
    tsMs?: number;
  }): number {
    const info = this.db
      .prepare(
        `INSERT INTO cli_quota_events (ts_ms, provider, event_type, peer_provider, detail)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        params.tsMs ?? Date.now(),
        params.provider,
        params.eventType,
        params.peerProvider ?? null,
        params.detail ?? null,
      );
    return Number(info.lastInsertRowid);
  }

  listRecentEvents(limit = 50): CliQuotaEventRow[] {
    return this.db
      .prepare('SELECT * FROM cli_quota_events ORDER BY ts_ms DESC, id DESC LIMIT ?')
      .all(limit) as CliQuotaEventRow[];
  }
}
