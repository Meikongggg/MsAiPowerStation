import fs from 'node:fs';
import path from 'node:path';
import type { FlightRecorderEntry } from '@powerstation/shared';
import type { SqliteDb } from '../db/index.js';

export interface ParsedHubLogRecord {
  tsMs: number;
  level: string;
  module_id: string;
  trace_id?: string;
  run_id?: string;
  session_id?: string;
  msg: string;
}

export interface CausalTraceEvent {
  tsMs: number;
  source: 'hub_log' | 'flight_recorder' | 'security_audit';
  moduleOrActor: string;
  kind: string;
  summary: string;
}

/**
 * FR-OBS-03 `hub logs` 本地离线只读日志查询：
 * 主服务宕机时亦可直接按模块/级别/关键词查询 hub.log
 */
export function queryHubLogs(
  hubLogPath: string,
  opts?: { moduleId?: string; level?: string; keyword?: string; limit?: number },
): ParsedHubLogRecord[] {
  if (!fs.existsSync(hubLogPath)) return [];
  const lines = fs.readFileSync(hubLogPath, 'utf8').split(/\r?\n/);
  const matched: ParsedHubLogRecord[] = [];

  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const moduleId = String(obj['module_id'] ?? obj['module'] ?? 'core');
      const level = String(obj['level'] ?? 'info').toLowerCase();
      const msg = String(obj['msg'] ?? '');
      const tsMs = Number(obj['tsMs'] ?? obj['time'] ?? 0);

      if (opts?.moduleId && moduleId !== opts.moduleId) continue;
      if (opts?.level && level !== opts.level.toLowerCase()) continue;
      if (opts?.keyword && !line.toLowerCase().includes(opts.keyword.toLowerCase())) continue;

      const traceId = typeof obj['trace_id'] === 'string' ? obj['trace_id'] : undefined;
      const runId = typeof obj['run_id'] === 'string' ? obj['run_id'] : undefined;
      const sessionId = typeof obj['session_id'] === 'string' ? obj['session_id'] : undefined;

      matched.push({
        tsMs,
        level,
        module_id: moduleId,
        ...(traceId ? { trace_id: traceId } : {}),
        ...(runId ? { run_id: runId } : {}),
        ...(sessionId ? { session_id: sessionId } : {}),
        msg,
      });
    } catch {
      // skip non-JSON line
    }
  }

  const limit = opts?.limit ?? 200;
  return matched.slice(-limit);
}

/**
 * FR-OBS-03 `hub trace <run_id|trace_id>` 离线因果链聚合：
 * 跨 hub.log、flight-recorder.jsonl 与 security_audit_log 按时间序串联单次执行全链路。
 */
export function buildCausalTrace(params: {
  hubLogPath: string;
  runsDir: string;
  db: SqliteDb;
  id: string;
}): CausalTraceEvent[] {
  const events: CausalTraceEvent[] = [];

  // 1. hub.log matching trace_id or run_id
  const logs = queryHubLogs(params.hubLogPath, { limit: 10_000 });
  for (const l of logs) {
    if (l.trace_id === params.id || l.run_id === params.id) {
      events.push({
        tsMs: l.tsMs,
        source: 'hub_log',
        moduleOrActor: l.module_id,
        kind: l.level,
        summary: l.msg,
      });
    }
  }

  // 2. flight-recorder.jsonl (direct run_id match or scan runs dir for trace_id)
  const directFr = path.join(params.runsDir, params.id, 'flight-recorder.jsonl');
  const candidateFiles: string[] = [];
  if (fs.existsSync(directFr)) {
    candidateFiles.push(directFr);
  } else if (fs.existsSync(params.runsDir)) {
    for (const sub of fs.readdirSync(params.runsDir)) {
      const f = path.join(params.runsDir, sub, 'flight-recorder.jsonl');
      if (fs.existsSync(f)) candidateFiles.push(f);
    }
  }

  for (const file of candidateFiles) {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as FlightRecorderEntry;
        if (entry.run_id === params.id || entry.trace_id === params.id) {
          events.push({
            tsMs: entry.tsMs,
            source: 'flight_recorder',
            moduleOrActor: entry.module_id,
            kind: entry.kind,
            summary: entry.summary,
          });
        }
      } catch {
        // skip
      }
    }
  }

  // 3. security_audit_log matching run_id
  const auditRows = params.db
    .prepare('SELECT ts_ms, actor, event_type, decision, action_summary FROM security_audit_log WHERE run_id = ?')
    .all(params.id) as Array<{
    ts_ms: number;
    actor: string;
    event_type: string;
    decision: string;
    action_summary: string;
  }>;

  for (const a of auditRows) {
    events.push({
      tsMs: a.ts_ms,
      source: 'security_audit',
      moduleOrActor: a.actor,
      kind: `${a.event_type}:${a.decision}`,
      summary: a.action_summary,
    });
  }

  events.sort((a, b) => a.tsMs - b.tsMs);
  return events;
}
