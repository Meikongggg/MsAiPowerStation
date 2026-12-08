import type { CanonicalBlock, SessionStatus, TaskRunStatus } from '@powerstation/shared';
import type { SqliteDb } from '../connection.js';

export interface SessionRow {
  session_id: string;
  short_id: number | null;
  session_key: string;
  scope_type: 'global' | 'project' | 'task';
  project_id: string | null;
  title: string;
  status: SessionStatus;
  model_override: string | null;
  active_cli_engine: 'codex_cli' | 'gemini_cli' | null;
  cli_session_ref: string | null;
  cli_session_updated_ms: number | null;
  dingtalk_space_type: 'IM_ROBOT' | 'IM_GROUP' | null;
  dingtalk_space_id: string | null;
  dingtalk_card_track_id: string | null;
  created_at_ms: number;
  updated_at_ms: number;
  archived_at_ms: number | null;
}

export interface SessionBindingRow {
  id: number;
  session_id: string;
  channel_id: 'dingtalk' | 'feishu' | 'wecom' | 'web';
  space_type: 'dm' | 'group' | 'thread';
  space_id: string;
  external_msg_id: string | null;
  external_card_id: string | null;
  external_thread_id: string | null;
  created_at_ms: number;
}

export interface TaskRunRow {
  run_id: string;
  session_id: string;
  trigger_source:
    | 'dingtalk_chat'
    | 'dingtalk_card'
    | 'channel_chat'
    | 'channel_card'
    | 'webhook'
    | 'cron'
    | 'heartbeat'
    | 'admin_ui';
  status: TaskRunStatus;
  starting_tier: 'L0' | 'L1' | 'L2' | 'L3' | null;
  current_tier: 'L0' | 'L1' | 'L2' | 'L3' | null;
  escalation_count: number;
  fallback_count: number;
  tainted: number;
  owner_pid: number | null;
  last_heartbeat_ms: number | null;
  error_code: string | null;
  error_message: string | null;
  started_at_ms: number;
  ended_at_ms: number | null;
}

export interface MessageRow {
  id: number;
  session_id: string;
  run_id: string | null;
  turn_index: number;
  role: 'system' | 'user' | 'assistant' | 'tool';
  blocks_json: string;
  token_estimate: number;
  is_compacted: number;
  summary_chunk_id: string | null;
  created_at_ms: number;
}

export class SessionsDao {
  constructor(private readonly db: SqliteDb) {}

  allocateNextShortId(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(short_id), 0) as max_id FROM sessions').get() as {
      max_id: number;
    };
    return row.max_id + 1;
  }

  upsertSession(params: {
    sessionId: string;
    shortId: number | null;
    sessionKey: string;
    scopeType: 'global' | 'project' | 'task';
    projectId?: string | null;
    title: string;
    status?: SessionStatus;
    nowMs?: number;
  }): SessionRow {
    const now = params.nowMs ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO sessions
         (session_id, short_id, session_key, scope_type, project_id, title, status, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           title = excluded.title,
           status = excluded.status,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        params.sessionId,
        params.shortId,
        params.sessionKey,
        params.scopeType,
        params.projectId ?? null,
        params.title,
        params.status ?? 'ACTIVE',
        now,
        now,
      );
    return this.getById(params.sessionId)!;
  }

  getById(sessionId: string): SessionRow | undefined {
    return this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId) as
      | SessionRow
      | undefined;
  }

  getByShortId(shortId: number): SessionRow | undefined {
    return this.db.prepare('SELECT * FROM sessions WHERE short_id = ?').get(shortId) as
      | SessionRow
      | undefined;
  }

  listSessions(limit = 50): SessionRow[] {
    return this.db
      .prepare('SELECT * FROM sessions ORDER BY updated_at_ms DESC LIMIT ?')
      .all(limit) as SessionRow[];
  }

  updateStatus(sessionId: string, status: SessionStatus, nowMs = Date.now()): void {
    const archivedAt = status === 'ARCHIVED' ? nowMs : null;
    this.db
      .prepare(
        'UPDATE sessions SET status = ?, updated_at_ms = ?, archived_at_ms = COALESCE(?, archived_at_ms) WHERE session_id = ?',
      )
      .run(status, nowMs, archivedAt, sessionId);
  }

  setModelOverride(sessionId: string, modelOverride: string | null, nowMs = Date.now()): void {
    this.db
      .prepare('UPDATE sessions SET model_override = ?, updated_at_ms = ? WHERE session_id = ?')
      .run(modelOverride, nowMs, sessionId);
  }

  // --- Multi-channel session_bindings (P1/P2 routing) ---
  addBinding(params: {
    sessionId: string;
    channelId: SessionBindingRow['channel_id'];
    spaceType: SessionBindingRow['space_type'];
    spaceId: string;
    externalMsgId?: string | null;
    externalCardId?: string | null;
    externalThreadId?: string | null;
    nowMs?: number;
  }): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO session_bindings
         (session_id, channel_id, space_type, space_id, external_msg_id, external_card_id, external_thread_id, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.sessionId,
        params.channelId,
        params.spaceType,
        params.spaceId,
        params.externalMsgId ?? null,
        params.externalCardId ?? null,
        params.externalThreadId ?? null,
        params.nowMs ?? Date.now(),
      );
  }

  findSessionByCardId(channelId: SessionBindingRow['channel_id'], cardId: string): SessionRow | undefined {
    return this.db
      .prepare(
        `SELECT s.* FROM sessions s
         INNER JOIN session_bindings b ON b.session_id = s.session_id
         WHERE b.channel_id = ? AND b.external_card_id = ? LIMIT 1`,
      )
      .get(channelId, cardId) as SessionRow | undefined;
  }

  findSessionByMsgId(channelId: SessionBindingRow['channel_id'], msgId: string): SessionRow | undefined {
    return this.db
      .prepare(
        `SELECT s.* FROM sessions s
         INNER JOIN session_bindings b ON b.session_id = s.session_id
         WHERE b.channel_id = ? AND b.external_msg_id = ? LIMIT 1`,
      )
      .get(channelId, msgId) as SessionRow | undefined;
  }

  findSessionByThreadId(
    channelId: SessionBindingRow['channel_id'],
    spaceId: string,
    threadId: string,
  ): SessionRow | undefined {
    return this.db
      .prepare(
        `SELECT s.* FROM sessions s
         INNER JOIN session_bindings b ON b.session_id = s.session_id
         WHERE b.channel_id = ? AND b.space_id = ? AND b.external_thread_id = ? LIMIT 1`,
      )
      .get(channelId, spaceId, threadId) as SessionRow | undefined;
  }

  // --- task_runs ---
  createTaskRun(params: {
    runId: string;
    sessionId: string;
    triggerSource: TaskRunRow['trigger_source'];
    status?: TaskRunStatus;
    startingTier?: 'L0' | 'L1' | 'L2' | 'L3' | null;
    ownerPid?: number | null;
    nowMs?: number;
  }): TaskRunRow {
    const now = params.nowMs ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO task_runs
         (run_id, session_id, trigger_source, status, starting_tier, current_tier, owner_pid, last_heartbeat_ms, started_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.runId,
        params.sessionId,
        params.triggerSource,
        params.status ?? 'RUNNING',
        params.startingTier ?? null,
        params.startingTier ?? null,
        params.ownerPid ?? process.pid,
        now,
        now,
      );
    return this.getTaskRun(params.runId)!;
  }

  getTaskRun(runId: string): TaskRunRow | undefined {
    return this.db.prepare('SELECT * FROM task_runs WHERE run_id = ?').get(runId) as
      | TaskRunRow
      | undefined;
  }

  listTaskRuns(limit = 50): TaskRunRow[] {
    return this.db
      .prepare('SELECT * FROM task_runs ORDER BY started_at_ms DESC LIMIT ?')
      .all(limit) as TaskRunRow[];
  }

  updateTaskRunStatus(
    runId: string,
    status: TaskRunStatus,
    extra?: { errorCode?: string; errorMessage?: string; nowMs?: number },
  ): void {
    const now = extra?.nowMs ?? Date.now();
    const isTerminal = ['COMPLETED', 'FAILED', 'CANCELLED', 'EXPIRED'].includes(status);
    this.db
      .prepare(
        `UPDATE task_runs
         SET status = ?,
             last_heartbeat_ms = ?,
             ended_at_ms = CASE WHEN ? = 1 THEN ? ELSE ended_at_ms END,
             error_code = COALESCE(?, error_code),
             error_message = COALESCE(?, error_message)
         WHERE run_id = ?`,
      )
      .run(
        status,
        now,
        isTerminal ? 1 : 0,
        now,
        extra?.errorCode ?? null,
        extra?.errorMessage ?? null,
        runId,
      );
  }

  /** 启动 INTERRUPTED 扫描器（FR-RES-03）：将非当前 PID 遗留的 RUNNING 任务原子置为 INTERRUPTED */
  markStaleRunningAsInterrupted(currentPid = process.pid, nowMs = Date.now()): TaskRunRow[] {
    const stale = this.db
      .prepare(
        `SELECT * FROM task_runs
         WHERE status = 'RUNNING' AND (owner_pid IS NULL OR owner_pid != ?)`,
      )
      .all(currentPid) as TaskRunRow[];

    if (stale.length === 0) return [];

    const updateStmt = this.db.prepare(
      `UPDATE task_runs SET status = 'INTERRUPTED', last_heartbeat_ms = ? WHERE run_id = ? AND status = 'RUNNING'`,
    );
    const tx = this.db.transaction(() => {
      for (const run of stale) {
        updateStmt.run(nowMs, run.run_id);
      }
    });
    tx();

    return stale.map((r) => ({ ...r, status: 'INTERRUPTED' as const, last_heartbeat_ms: nowMs }));
  }

  // --- Append-only Canonical IR messages ---
  appendMessage(params: {
    sessionId: string;
    runId?: string | null;
    role: MessageRow['role'];
    blocks: CanonicalBlock[];
    tokenEstimate?: number;
    nowMs?: number;
  }): MessageRow {
    const maxTurn = this.db
      .prepare('SELECT COALESCE(MAX(turn_index), -1) as max_turn FROM messages WHERE session_id = ?')
      .get(params.sessionId) as { max_turn: number };
    const nextTurn = maxTurn.max_turn + 1;
    const now = params.nowMs ?? Date.now();
    const res = this.db
      .prepare(
        `INSERT INTO messages (session_id, run_id, turn_index, role, blocks_json, token_estimate, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.sessionId,
        params.runId ?? null,
        nextTurn,
        params.role,
        JSON.stringify(params.blocks),
        params.tokenEstimate ?? 0,
        now,
      );
    return this.db.prepare('SELECT * FROM messages WHERE id = ?').get(res.lastInsertRowid) as MessageRow;
  }

  listActiveMessages(sessionId: string): MessageRow[] {
    return this.db
      .prepare(
        'SELECT * FROM messages WHERE session_id = ? AND is_compacted = 0 ORDER BY turn_index ASC',
      )
      .all(sessionId) as MessageRow[];
  }
}
