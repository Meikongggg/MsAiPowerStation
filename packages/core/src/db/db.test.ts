import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ApprovalsDao,
  AuditLogDao,
  LedgerDao,
  openHubDatabase,
  OutboxDao,
  RawEventsDao,
  runMigrations,
  SessionsDao,
  SystemKvDao,
  type SqliteDb,
} from './index.js';

describe('T1.4 SQLite WAL, 0001_init.sql & Core DAOs', () => {
  let tmpDir: string;
  let db: SqliteDb;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msai-t14-'));
    db = openHubDatabase(path.join(tmpDir, 'hub.db'));
    runMigrations(db);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enables WAL + foreign_keys and idempotently creates all 20 tables + FTS5 triggers', () => {
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);

    // Re-running migrations must be a no-op
    expect(runMigrations(db)).toEqual([]);

    const tables = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'memory_fts_%'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);

    expect(tables).toContain('schema_migrations');
    expect(tables).toContain('sessions');
    expect(tables).toContain('session_bindings');
    expect(tables).toContain('task_runs');
    expect(tables).toContain('approval_requests');
    expect(tables).toContain('raw_events');
    expect(tables).toContain('model_usage_ledger');
    expect(tables).toContain('security_audit_log');
    expect(tables).toContain('skill_metrics');
    expect(tables).toContain('memory_entries');
    expect(tables).toContain('memory_fts');
    expect(tables).toHaveLength(20);

    // Verify FTS5 sync trigger on insert/update/delete
    const now = Date.now();
    const ins = db
      .prepare(
        `INSERT INTO memory_entries (scope, source_type, category, title, content, tags_json, created_at_ms, updated_at_ms)
         VALUES ('global', 'verified_root_cause', 'pitfall', 'Seatbelt nesting', 'macOS sandbox_init forbids nested seatbelts', '["seatbelt"]', ?, ?)`,
      )
      .run(now, now);
    const hits = db
      .prepare("SELECT rowid FROM memory_fts WHERE memory_fts MATCH 'seatbelt'")
      .all() as Array<{ rowid: number }>;
    expect(hits.map((h) => h.rowid)).toContain(Number(ins.lastInsertRowid));
  });

  it('supports multi-channel session bindings, INTERRUPTED recovery scan, and atomic CAS approvals', () => {
    const sessions = new SessionsDao(db);
    const approvals = new ApprovalsDao(db);
    const kv = new SystemKvDao(db);
    const outbox = new OutboxDao(db);

    kv.setJson('system_halted', false);
    expect(kv.getJson<boolean>('system_halted')).toBe(false);

    const outboxId = outbox.enqueue({ channel: 'dingtalk_md', dedupKey: 'dk1', payload: { text: 'hi' } });
    expect(outboxId).toBeGreaterThan(0);
    expect(outbox.enqueue({ channel: 'dingtalk_md', dedupKey: 'dk1', payload: { text: 'dup' } })).toBeNull();
    expect(outbox.countPending()).toBe(1);

    const shortId = sessions.allocateNextShortId();
    sessions.upsertSession({
      sessionId: 'task:01J9X',
      shortId,
      sessionKey: 'task:01J9X',
      scopeType: 'task',
      title: 'Fix bug',
    });
    sessions.addBinding({
      sessionId: 'task:01J9X',
      channelId: 'feishu',
      spaceType: 'thread',
      spaceId: 'oc_1',
      externalThreadId: 'th_99',
    });
    expect(sessions.findSessionByThreadId('feishu', 'oc_1', 'th_99')?.session_id).toBe('task:01J9X');

    // Create a run owned by a different PID and verify startup INTERRUPTED scan
    sessions.createTaskRun({
      runId: 'run_stale',
      sessionId: 'task:01J9X',
      triggerSource: 'dingtalk_chat',
      ownerPid: 999999,
    });
    const interrupted = sessions.markStaleRunningAsInterrupted(process.pid);
    expect(interrupted.map((r) => r.run_id)).toEqual(['run_stale']);
    expect(sessions.getTaskRun('run_stale')?.status).toBe('INTERRUPTED');

    // Approval CAS: only first decision wins
    approvals.create({
      approvalId: 'apr_01',
      runId: 'run_stale',
      sessionId: 'task:01J9X',
      stepIndex: 1,
      toolName: 'run_shell',
      toolCallId: 'c1',
      canonicalArgsJson: '{"cmd":"echo hi"}',
      argsSha256: 'a'.repeat(64),
      riskLevel: 'HIGH',
      policyRuleId: 'shell.default',
      summaryMarkdown: 'echo hi',
      channelCards: [{ channelId: 'dingtalk', spaceId: 'IM_ROBOT.u1', cardId: 'appr:apr_01' }],
    });

    const first = approvals.casDecide({
      approvalId: 'apr_01',
      nextStatus: 'APPROVED_EXECUTING',
      approverChannelId: 'dingtalk',
      approverStaffId: 'staff_1',
    });
    const second = approvals.casDecide({
      approvalId: 'apr_01',
      nextStatus: 'REJECTED',
      approverChannelId: 'web',
      approverStaffId: 'local_admin',
    });
    expect(first).toBe(true);
    expect(second).toBe(false);
  });

  it('tracks 5-stage raw_events, ModelChannel ledger, and tamper-evident audit hash chain', () => {
    const rawEvents = new RawEventsDao(db);
    const ledger = new LedgerDao(db);
    const audit = new AuditLogDao(db);

    expect(
      rawEvents.insertIdempotent({
        eventId: 'evt_1',
        source: 'github',
        dedupKey: 'gh_deliv_1',
        eventType: 'pull_request.opened',
        payloadJson: '{}',
        pipelineStage: 'INGESTED',
      }),
    ).toBe(true);
    expect(
      rawEvents.insertIdempotent({
        eventId: 'evt_1_dup',
        source: 'github',
        dedupKey: 'gh_deliv_1',
        eventType: 'pull_request.opened',
        payloadJson: '{}',
        pipelineStage: 'INGESTED',
      }),
    ).toBe(false);
    rawEvents.updateStage('evt_1', 'DISPATCHED', { routingAction: 'INVOKE_AGENT' });

    ledger.record({
      channel: 'openai_api',
      tier: 'L2',
      provider: 'openai',
      model: 'gpt-4o',
      inputTokens: 1000,
      cachedInputTokens: 500,
      outputTokens: 200,
      costUsd: 0.015,
      cacheSavedUsd: 0.005,
      latencyMs: 650,
      status: 'OK',
    });
    expect(ledger.sumCostSince(0).totalCostUsd).toBeCloseTo(0.015);

    audit.append({
      eventType: 'POLICY_DENY',
      actor: 'agent_loop',
      toolName: 'read_file',
      actionSummary: 'Blocked ~/.ssh/id_ed25519',
      policyTier: 2,
      decision: 'DENY',
    });
    audit.append({
      eventType: 'APPROVAL_DECISION',
      actor: 'user:staff_1',
      actionSummary: 'Approved apr_01',
      decision: 'APPROVED',
    });
    expect(audit.verifyChain()).toEqual({ ok: true, checked: 2 });

    // Tampering with an audit row must break chain verification
    db.prepare("UPDATE security_audit_log SET action_summary = 'TAMPERED' WHERE id = 1").run();
    const tampered = audit.verifyChain();
    expect(tampered.ok).toBe(false);
    expect(tampered.brokenAtId).toBe(1);
  });
});
