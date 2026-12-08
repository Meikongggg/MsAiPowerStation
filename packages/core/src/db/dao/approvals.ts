import type { ApprovalChannelCardRef, ApprovalStatus } from '@powerstation/shared';
import type { SqliteDb } from '../connection.js';

export interface ApprovalRow {
  approval_id: string;
  run_id: string;
  session_id: string;
  step_index: number;
  tool_name: string;
  tool_call_id: string;
  canonical_args_json: string;
  args_sha256: string;
  risk_level: 'MEDIUM' | 'HIGH' | 'CRITICAL';
  policy_rule_id: string;
  summary_markdown: string;
  channel_cards_json: string;
  status: ApprovalStatus;
  approver_channel_id: string | null;
  approver_staff_id: string | null;
  user_instruction: string | null;
  created_at_ms: number;
  expires_at_ms: number;
  decided_at_ms: number | null;
}

export class ApprovalsDao {
  constructor(private readonly db: SqliteDb) {}

  create(params: {
    approvalId: string;
    runId: string;
    sessionId: string;
    stepIndex: number;
    toolName: string;
    toolCallId: string;
    canonicalArgsJson: string;
    argsSha256: string;
    riskLevel: ApprovalRow['risk_level'];
    policyRuleId: string;
    summaryMarkdown: string;
    channelCards?: ApprovalChannelCardRef[];
    ttlMs?: number;
    nowMs?: number;
  }): ApprovalRow {
    const now = params.nowMs ?? Date.now();
    const expiresAt = now + (params.ttlMs ?? 1_800_000);
    this.db
      .prepare(
        `INSERT INTO approval_requests
         (approval_id, run_id, session_id, step_index, tool_name, tool_call_id,
          canonical_args_json, args_sha256, risk_level, policy_rule_id, summary_markdown,
          channel_cards_json, status, created_at_ms, expires_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
      )
      .run(
        params.approvalId,
        params.runId,
        params.sessionId,
        params.stepIndex,
        params.toolName,
        params.toolCallId,
        params.canonicalArgsJson,
        params.argsSha256,
        params.riskLevel,
        params.policyRuleId,
        params.summaryMarkdown,
        JSON.stringify(params.channelCards ?? []),
        now,
        expiresAt,
      );
    return this.getById(params.approvalId)!;
  }

  getById(approvalId: string): ApprovalRow | undefined {
    return this.db
      .prepare('SELECT * FROM approval_requests WHERE approval_id = ?')
      .get(approvalId) as ApprovalRow | undefined;
  }

  list(status?: ApprovalStatus, limit = 50): ApprovalRow[] {
    if (status) {
      return this.db
        .prepare('SELECT * FROM approval_requests WHERE status = ? ORDER BY created_at_ms DESC LIMIT ?')
        .all(status, limit) as ApprovalRow[];
    }
    return this.db
      .prepare('SELECT * FROM approval_requests ORDER BY created_at_ms DESC LIMIT ?')
      .all(limit) as ApprovalRow[];
  }

  updateChannelCards(approvalId: string, cards: ApprovalChannelCardRef[]): void {
    this.db
      .prepare('UPDATE approval_requests SET channel_cards_json = ? WHERE approval_id = ?')
      .run(JSON.stringify(cards), approvalId);
  }

  /**
   * 原子 CAS 乐观锁决策（FR-SEC-03 / ARCH-SEC-06）：
   * 仅当 status = 'PENDING' 且未过期时更新成功，并发双击严格仅 1 次返回 true。
   */
  casDecide(params: {
    approvalId: string;
    nextStatus: 'APPROVED_EXECUTING' | 'REJECTED' | 'REVISED_REPLANNING' | 'CANCELLED';
    approverChannelId: string;
    approverStaffId: string;
    userInstruction?: string | null;
    nowMs?: number;
  }): boolean {
    const now = params.nowMs ?? Date.now();
    const res = this.db
      .prepare(
        `UPDATE approval_requests
         SET status = ?, approver_channel_id = ?, approver_staff_id = ?, user_instruction = ?, decided_at_ms = ?
         WHERE approval_id = ? AND status = 'PENDING' AND expires_at_ms > ?`,
      )
      .run(
        params.nextStatus,
        params.approverChannelId,
        params.approverStaffId,
        params.userInstruction ?? null,
        now,
        params.approvalId,
        now,
      );
    return res.changes === 1;
  }

  markTerminal(approvalId: string, status: 'EXECUTED' | 'FAILED'): void {
    this.db
      .prepare('UPDATE approval_requests SET status = ? WHERE approval_id = ?')
      .run(status, approvalId);
  }

  /** 批量过期所有已超时的 PENDING 审批（30min Fail-Safe） */
  expirePending(nowMs = Date.now()): ApprovalRow[] {
    const expired = this.db
      .prepare("SELECT * FROM approval_requests WHERE status = 'PENDING' AND expires_at_ms <= ?")
      .all(nowMs) as ApprovalRow[];
    if (expired.length === 0) return [];
    this.db
      .prepare(
        `UPDATE approval_requests
         SET status = 'EXPIRED', approver_channel_id = 'timeout_watchdog', decided_at_ms = ?
         WHERE status = 'PENDING' AND expires_at_ms <= ?`,
      )
      .run(nowMs, nowMs);
    return expired.map((r) => ({ ...r, status: 'EXPIRED' as const, decided_at_ms: nowMs }));
  }

  /** 全局急停：批量取消全部 PENDING 审批 */
  cancelAllPending(nowMs = Date.now()): number {
    const res = this.db
      .prepare(
        `UPDATE approval_requests
         SET status = 'CANCELLED', approver_channel_id = 'kill_switch', decided_at_ms = ?
         WHERE status = 'PENDING'`,
      )
      .run(nowMs);
    return res.changes;
  }
}
