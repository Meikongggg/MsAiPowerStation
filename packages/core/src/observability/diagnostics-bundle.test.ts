import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openHubDatabase, runMigrations, SessionsDao } from '../db/index.js';
import { exportDiagnosticsBundle, formatQuickDiagSummary } from './diagnostics-bundle.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T4.5 Second-pass redacted diagnostics bundle & /diag quick summary', () => {
  it('redacts secrets in second pass, produces valid DiagnosticsBundleManifest, aborts on raw private key, and formats /diag', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-diag-test-'));
    tempDirs.push(dir);
    const hubLogPath = path.join(dir, 'hub.log');
    const runsDir = path.join(dir, 'runs');
    const outDir = path.join(dir, 'bundles');

    const fakeKey = 'sk-' + 'abcdef1234567890abcdef1234567890';
    fs.writeFileSync(hubLogPath, `{"msg":"leaked ${fakeKey}"}\n`, 'utf8');
    fs.mkdirSync(path.join(runsDir, 'run-diag-1'), { recursive: true });
    fs.writeFileSync(
      path.join(runsDir, 'run-diag-1', 'flight-recorder.jsonl'),
      JSON.stringify({
        seq: 1,
        tsMs: Date.now(),
        trace_id: 'tr-diag-1',
        session_id: 'sess-1',
        run_id: 'run-diag-1',
        module_id: 'security',
        kind: 'error',
        summary: 'Blocked ~/.ssh read',
      }) + '\n',
      'utf8',
    );

    const exported = exportDiagnosticsBundle({
      outputRootDir: outDir,
      hubLogPath,
      runsDir,
      runIds: ['run-diag-1'],
      healthSnapshot: { ok: true },
    });

    expect(exported.manifest.redactionApplied).toBe(true);
    expect(exported.manifest.includedRunIds).toEqual(['run-diag-1']);
    const exportedLog = fs.readFileSync(path.join(exported.bundleDir, 'hub.log'), 'utf8');
    expect(exportedLog).not.toContain(fakeKey);
    expect(exportedLog).toContain('[REDACTED:');

    // Unredacted private key leak aborts export cleanly
    const pemHeader = '-----BEGIN RSA ' + 'PRIVATE KEY-----';
    const pemFooter = '-----END RSA ' + 'PRIVATE KEY-----';
    expect(() =>
      exportDiagnosticsBundle({
        outputRootDir: outDir,
        hubLogPath,
        runsDir,
        configSnapshots: { 'leaked.pem': `${pemHeader}\nMIIE...\n${pemFooter}` },
        skipSecondPassRedactionForTest: true,
      }),
    ).toThrow(/detected unredacted private key block/);

    // /diag zero-LLM summary
    const db = openHubDatabase(path.join(dir, 'hub.db'));
    runMigrations(db);
    const sessions = new SessionsDao(db);
    sessions.upsertSession({
      sessionId: 'sess-1',
      shortId: 1,
      sessionKey: 'chat:main',
      scopeType: 'global',
      title: 'Diag test',
    });
    sessions.createTaskRun({
      runId: 'run-diag-1',
      sessionId: 'sess-1',
      triggerSource: 'dingtalk_chat',
    });
    sessions.updateTaskRunStatus('run-diag-1', 'FAILED', {
      errorCode: 'SEC_POLICY_DENIED_TIER2',
      errorMessage: 'Denied ~/.ssh',
    });

    const summary = formatQuickDiagSummary({ runsDir, db, runId: 'run-diag-1' });
    expect(summary).toContain('SEC_POLICY_DENIED_TIER2');
    expect(summary).toContain('tr-diag-1');
    expect(summary).toContain('Blocked ~/.ssh read');

    db.close();
  });
});
