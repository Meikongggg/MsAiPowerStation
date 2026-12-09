import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AuditLogDao, openHubDatabase, runMigrations } from '../db/index.js';
import { buildCausalTrace, queryHubLogs } from './logs-and-trace.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T4.6 Offline hub logs & hub trace causal chain CLI', () => {
  it('filters hub.log by module/level and reconstructs chronological causal trace across log, flight-recorder, and audit DB', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-cli-trace-'));
    tempDirs.push(dir);
    const hubLogPath = path.join(dir, 'hub.log');
    const runsDir = path.join(dir, 'runs');
    const db = openHubDatabase(path.join(dir, 'hub.db'));
    runMigrations(db);

    const t0 = 1_750_000_000_000;
    fs.writeFileSync(
      hubLogPath,
      [
        JSON.stringify({ tsMs: t0, level: 'info', module_id: 'webhook', run_id: 'run-99', trace_id: 'tr-99', msg: 'Received event' }),
        JSON.stringify({ tsMs: t0 + 100, level: 'error', module_id: 'security', run_id: 'run-99', trace_id: 'tr-99', msg: 'Blocked command' }),
        JSON.stringify({ tsMs: t0 + 200, level: 'info', module_id: 'other', run_id: 'run-other', msg: 'Unrelated' }),
      ].join('\n') + '\n',
      'utf8',
    );

    fs.mkdirSync(path.join(runsDir, 'run-99'), { recursive: true });
    fs.writeFileSync(
      path.join(runsDir, 'run-99', 'flight-recorder.jsonl'),
      JSON.stringify({
        seq: 1,
        tsMs: t0 + 50,
        trace_id: 'tr-99',
        session_id: 'sess-99',
        run_id: 'run-99',
        module_id: 'agent-loop',
        kind: 'tool_exec',
        summary: 'Attempted read_file ~/.ssh/id_ed25519',
      }) + '\n',
      'utf8',
    );

    const auditDao = new AuditLogDao(db);
    auditDao.append({
      tsMs: t0 + 80,
      eventType: 'POLICY_DENY',
      runId: 'run-99',
      actor: 'agent',
      actionSummary: 'Denied ~/.ssh/id_ed25519',
      decision: 'DENY',
    });

    const errLogs = queryHubLogs(hubLogPath, { moduleId: 'security', level: 'error' });
    expect(errLogs).toHaveLength(1);
    expect(errLogs[0]?.msg).toBe('Blocked command');

    const chain = buildCausalTrace({ hubLogPath, runsDir, db, id: 'run-99' });
    expect(chain).toHaveLength(4);
    expect(chain.map((e) => e.source)).toEqual([
      'hub_log',
      'flight_recorder',
      'security_audit',
      'hub_log',
    ]);

    db.close();
  });
});
