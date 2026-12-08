import crypto from 'node:crypto';
import type { ModelChannel, ModelTier, WebhookPipelineStage } from '@powerstation/shared';
import type { SqliteDb } from '../connection.js';

export interface RawEventInsert {
  eventId: string;
  source: string;
  dedupKey: string;
  entityKey?: string | null;
  eventType: string;
  payloadJson: string;
  pipelineStage: WebhookPipelineStage;
  dropReason?: string | null;
  mergedIntoEventId?: string | null;
  receivedAtMs?: number;
}

export class RawEventsDao {
  constructor(private readonly db: SqliteDb) {}

  insertIdempotent(params: RawEventInsert): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO raw_events
         (event_id, source, dedup_key, entity_key, event_type, payload_json, pipeline_stage, drop_reason, merged_into_event_id, received_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.eventId,
        params.source,
        params.dedupKey,
        params.entityKey ?? null,
        params.eventType,
        params.payloadJson,
        params.pipelineStage,
        params.dropReason ?? null,
        params.mergedIntoEventId ?? null,
        params.receivedAtMs ?? Date.now(),
      );
    return res.changes === 1;
  }

  updateStage(
    eventId: string,
    stage: WebhookPipelineStage,
    extra?: { dropReason?: string; mergedIntoEventId?: string; routingAction?: string; matchedRule?: string; sessionKey?: string },
  ): void {
    this.db
      .prepare(
        `UPDATE raw_events
         SET pipeline_stage = ?,
             drop_reason = COALESCE(?, drop_reason),
             merged_into_event_id = COALESCE(?, merged_into_event_id),
             routing_action = COALESCE(?, routing_action),
             matched_rule = COALESCE(?, matched_rule),
             session_key = COALESCE(?, session_key),
             processed_at_ms = ?
         WHERE event_id = ?`,
      )
      .run(
        stage,
        extra?.dropReason ?? null,
        extra?.mergedIntoEventId ?? null,
        extra?.routingAction ?? null,
        extra?.matchedRule ?? null,
        extra?.sessionKey ?? null,
        Date.now(),
        eventId,
      );
  }
}

export interface LedgerInsert {
  runId?: string | null;
  sessionId?: string | null;
  channel: ModelChannel;
  tier: ModelTier;
  provider: string;
  model: string;
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  reasoningTokens?: number;
  costUsd: number;
  cacheSavedUsd?: number;
  latencyMs: number;
  status: 'OK' | 'RATE_LIMITED' | 'ERROR' | 'TIMEOUT';
  tsMs?: number;
}

export class LedgerDao {
  constructor(private readonly db: SqliteDb) {}

  record(entry: LedgerInsert): number {
    const res = this.db
      .prepare(
        `INSERT INTO model_usage_ledger
         (ts_ms, run_id, session_id, channel, tier, provider, model,
          input_tokens, cached_input_tokens, output_tokens, reasoning_tokens,
          cost_usd, cache_saved_usd, latency_ms, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.tsMs ?? Date.now(),
        entry.runId ?? null,
        entry.sessionId ?? null,
        entry.channel,
        entry.tier,
        entry.provider,
        entry.model,
        entry.inputTokens,
        entry.cachedInputTokens ?? 0,
        entry.outputTokens,
        entry.reasoningTokens ?? 0,
        entry.costUsd,
        entry.cacheSavedUsd ?? 0,
        entry.latencyMs,
        entry.status,
      );
    return Number(res.lastInsertRowid);
  }

  sumCostSince(sinceMs: number): { totalCostUsd: number; totalCacheSavedUsd: number; requests: number } {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(cost_usd), 0) as total_cost,
                COALESCE(SUM(cache_saved_usd), 0) as total_saved,
                COUNT(*) as cnt
         FROM model_usage_ledger WHERE ts_ms >= ?`,
      )
      .get(sinceMs) as { total_cost: number; total_saved: number; cnt: number };
    return {
      totalCostUsd: row.total_cost,
      totalCacheSavedUsd: row.total_saved,
      requests: row.cnt,
    };
  }
}

export interface AuditLogEntryInput {
  eventType:
    | 'POLICY_ALLOW'
    | 'POLICY_APPROVAL_REQ'
    | 'POLICY_DENY'
    | 'APPROVAL_DECISION'
    | 'SANDBOX_EXEC'
    | 'SANDBOX_VIOLATION'
    | 'WORKTREE_OP'
    | 'SECRET_REDACTED'
    | 'KEYCHAIN_ACCESS'
    | 'CONFIG_CHANGED';
  runId?: string | null;
  sessionId?: string | null;
  sessionKey?: string | null;
  actor: string;
  toolName?: string | null;
  actionSummary: string;
  argsRedactedJson?: string | null;
  argsSha256?: string | null;
  policyTier?: 0 | 1 | 2 | null;
  policyRuleId?: string | null;
  decision: 'ALLOW' | 'ASK' | 'DENY' | 'APPROVED' | 'REJECTED' | 'EXPIRED' | 'REDACTED' | 'ERROR';
  approvalId?: string | null;
  approverStaffId?: string | null;
  sandboxProfile?: string | null;
  exitCode?: number | null;
  durationMs?: number | null;
  redactionCount?: number;
  tsMs?: number;
}

export interface AuditLogRow {
  id: number;
  ts_ms: number;
  event_type: string;
  actor: string;
  action_summary: string;
  decision: string;
  prev_hash: string;
  entry_hash: string;
}

function computeAuditEntryHash(
  prevHash: string,
  fields: { tsMs: number; eventType: string; actor: string; actionSummary: string; decision: string },
): string {
  const payload = [
    prevHash,
    String(fields.tsMs),
    fields.eventType,
    fields.actor,
    fields.actionSummary,
    fields.decision,
  ].join('|');
  return crypto.createHash('sha256').update(payload).digest('hex');
}

export class AuditLogDao {
  constructor(private readonly db: SqliteDb) {}

  append(input: AuditLogEntryInput): { id: number; entryHash: string } {
    const tsMs = input.tsMs ?? Date.now();
    const tx = this.db.transaction(() => {
      const last = this.db
        .prepare('SELECT entry_hash FROM security_audit_log ORDER BY id DESC LIMIT 1')
        .get() as { entry_hash: string } | undefined;
      const prevHash = last?.entry_hash ?? 'GENESIS';
      const entryHash = computeAuditEntryHash(prevHash, {
        tsMs,
        eventType: input.eventType,
        actor: input.actor,
        actionSummary: input.actionSummary,
        decision: input.decision,
      });

      const res = this.db
        .prepare(
          `INSERT INTO security_audit_log
           (ts_ms, event_type, run_id, session_id, session_key, actor, tool_name,
            action_summary, args_redacted_json, args_sha256, policy_tier, policy_rule_id,
            decision, approval_id, approver_staff_id, sandbox_profile, exit_code, duration_ms,
            redaction_count, prev_hash, entry_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          tsMs,
          input.eventType,
          input.runId ?? null,
          input.sessionId ?? null,
          input.sessionKey ?? null,
          input.actor,
          input.toolName ?? null,
          input.actionSummary,
          input.argsRedactedJson ?? null,
          input.argsSha256 ?? null,
          input.policyTier ?? null,
          input.policyRuleId ?? null,
          input.decision,
          input.approvalId ?? null,
          input.approverStaffId ?? null,
          input.sandboxProfile ?? null,
          input.exitCode ?? null,
          input.durationMs ?? null,
          input.redactionCount ?? 0,
          prevHash,
          entryHash,
        );

      return { id: Number(res.lastInsertRowid), entryHash };
    });

    return tx();
  }

  listRecent(limit = 50): AuditLogRow[] {
    return this.db
      .prepare('SELECT id, ts_ms, event_type, actor, action_summary, decision, prev_hash, entry_hash FROM security_audit_log ORDER BY id DESC LIMIT ?')
      .all(limit) as AuditLogRow[];
  }

  verifyChain(): { ok: boolean; checked: number; brokenAtId?: number } {
    const rows = this.db
      .prepare('SELECT id, ts_ms, event_type, actor, action_summary, decision, prev_hash, entry_hash FROM security_audit_log ORDER BY id ASC')
      .all() as AuditLogRow[];

    let expectedPrev = 'GENESIS';
    for (const row of rows) {
      if (row.prev_hash !== expectedPrev) {
        return { ok: false, checked: rows.length, brokenAtId: row.id };
      }
      const recomputed = computeAuditEntryHash(row.prev_hash, {
        tsMs: row.ts_ms,
        eventType: row.event_type,
        actor: row.actor,
        actionSummary: row.action_summary,
        decision: row.decision,
      });
      if (recomputed !== row.entry_hash) {
        return { ok: false, checked: rows.length, brokenAtId: row.id };
      }
      expectedPrev = row.entry_hash;
    }

    return { ok: true, checked: rows.length };
  }
}
