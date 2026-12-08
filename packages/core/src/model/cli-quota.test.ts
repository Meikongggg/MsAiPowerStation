import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CliQuotaDao, openHubDatabase, runMigrations, type SqliteDb } from '../db/index.js';
import { CliQuotaManager } from './cli-quota-manager.js';

describe('T2.1 CliQuotaDao & CliQuotaManager', () => {
  let tmpDir: string;
  let db: SqliteDb;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msai-t21-'));
    db = openHubDatabase(path.join(tmpDir, 'hub.db'));
    runMigrations(db);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('tracks usage windows, exponential 429 cooldowns, and auto-recovers after cooldown expires', () => {
    const dao = new CliQuotaDao(db);
    const mgr = new CliQuotaManager(dao);

    const t0 = 1_700_000_000_000;
    mgr.recordRequest('codex_cli', 1200, t0);
    expect(mgr.getProviderView('codex_cli', t0).usedRequests).toBe(1);
    expect(dao.getSnapshot('codex_cli', 'weekly')?.used_requests).toBe(1);

    const until1 = mgr.markRateLimited('codex_cli', { nowMs: t0 });
    expect(until1).toBe(t0 + 5 * 60_000);
    expect(mgr.isCoolingDown('codex_cli', t0 + 1000)).toBe(true);

    // Consecutive 429 escalates cooldown to 15 min
    const until2 = mgr.markRateLimited('codex_cli', { nowMs: t0 + 1000 });
    expect(until2).toBe(t0 + 1000 + 15 * 60_000);

    // After expiry, cooldown clears and logs COOLDOWN_END
    expect(mgr.isCoolingDown('codex_cli', until2 + 1)).toBe(false);
    const events = dao.listRecentEvents(10);
    expect(events.some((e) => e.event_type === 'COOLDOWN_END')).toBe(true);
  });

  it('parses /status quota percentage and degrades gracefully on malformed probe output', () => {
    const dao = new CliQuotaDao(db);
    const mgr = new CliQuotaManager(dao);

    const okRes = mgr.updateFromStatusProbe('gemini_cli', 'Gemini Pro daily usage: 42.5% remaining');
    expect(okRes.ok).toBe(true);
    expect(mgr.getProviderView('gemini_cli').quotaPct).toBe(42.5);

    const badRes = mgr.updateFromStatusProbe('gemini_cli', 'unexpected status format without numbers');
    expect(badRes.ok).toBe(false);
    expect(dao.listRecentEvents(5).some((e) => e.event_type === 'PROBE_FAILED')).toBe(true);
  });
});
