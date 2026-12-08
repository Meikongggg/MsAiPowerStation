import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PowerModule } from '@powerstation/shared';
import { openHubDatabase, runMigrations, type SqliteDb } from '../db/index.js';
import { initDefaultConfigs } from '../storage/fs-ssot.js';
import { InMemoryKeychainBackend, KeychainStore } from '../storage/keychain.js';
import { HubLogger } from '../storage/logger.js';
import type { HubPaths } from '../storage/paths.js';
import { PowerKernel, topoSortModules, type KernelContext } from './index.js';

function createMockModule(
  id: string,
  deps: string[],
  log: string[],
): PowerModule<KernelContext> {
  return {
    manifest: {
      id,
      name: id,
      version: '0.1.0',
      kind: 'runtime_service',
      dependencies: deps,
      reloadMode: 'module_restart',
      uiMeta: [],
    },
    async init() {
      log.push(`init:${id}`);
    },
    async start() {
      log.push(`start:${id}`);
    },
    async healthCheck() {
      return {
        moduleId: id,
        enabled: true,
        lifecycleState: 'RUNNING',
        health: 'HEALTHY',
        lastCheckedAtMs: Date.now(),
      };
    },
    async stop(reason) {
      log.push(`stop:${id}:${reason}`);
    },
  };
}

describe('T1.5 PowerKernel microkernel', () => {
  let tmpDir: string;
  let paths: HubPaths;
  let db: SqliteDb;
  let logger: HubLogger;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msai-t15-'));
    paths = initDefaultConfigs(tmpDir);
    db = openHubDatabase(paths.dbPath);
    runMigrations(db);
    logger = new HubLogger({ baseLevel: 'info' });
  });

  afterEach(() => {
    logger.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('detects circular dependencies in DAG topoSort', () => {
    expect(() =>
      topoSortModules([
        { id: 'mod-a', dependencies: ['mod-b'] },
        { id: 'mod-b', dependencies: ['mod-a'] },
      ]),
    ).toThrowError(/Circular module dependency/);
  });

  it('boots modules in DAG order, supports reloadModule without affecting peers, and shuts down in reverse', async () => {
    const log: string[] = [];
    const kernel = new PowerKernel({
      paths,
      db,
      keychain: new KeychainStore(new InMemoryKeychainBackend()),
      logger,
    });

    kernel.registerModule(createMockModule('mod-b', ['mod-a'], log));
    kernel.registerModule(createMockModule('mod-a', [], log));

    const res = await kernel.boot();
    expect(res.safeMode).toBe(false);
    expect(res.startedModules).toEqual(['mod-a', 'mod-b']);
    expect(log).toEqual(['init:mod-a', 'start:mod-a', 'init:mod-b', 'start:mod-b']);

    // Reload only mod-b
    log.length = 0;
    await kernel.reloadModule('mod-b', 'test_reload');
    expect(log).toEqual(['stop:mod-b:test_reload', 'init:mod-b', 'start:mod-b']);

    // Shutdown in reverse order (mod-b before mod-a)
    log.length = 0;
    await kernel.shutdown('sigterm');
    expect(log).toEqual(['stop:mod-b:sigterm', 'stop:mod-a:sigterm']);
  });

  it('enters Safe Mode after 3 unclean exits in 5 minutes and trips module circuit breaker', async () => {
    const kc = new KeychainStore(new InMemoryKeychainBackend());

    // Simulate 3 crashes (boot without shutdown)
    for (let i = 0; i < 3; i++) {
      const k = new PowerKernel({ paths, db, keychain: kc, logger });
      k.registerModule(createMockModule('mod-a', [], []));
      const r = await k.boot({ nowMs: 1_700_000_000_000 + i * 10_000 });
      expect(r.safeMode).toBe(false);
    }

    // 4th boot sees 3 unclean crashes -> Safe Mode
    const k4 = new PowerKernel({ paths, db, keychain: kc, logger });
    k4.registerModule(createMockModule('mod-a', [], []));
    const r4 = await k4.boot({ nowMs: 1_700_000_035_000 });
    expect(r4.safeMode).toBe(true);
    expect(r4.startedModules).toEqual([]);

    // Circuit breaker: 5 failures within 60s
    k4.clearSafeMode();
    for (let i = 0; i < 4; i++) {
      expect(await k4.recordModuleFailure('mod-a', 'boom', 1_700_000_100_000 + i * 1000)).toBe(false);
    }
    expect(await k4.recordModuleFailure('mod-a', 'boom', 1_700_000_105_000)).toBe(true);
  });

  it('scans INTERRUPTED runs on boot and writes redacted flight-recorder.jsonl', async () => {
    const kernel = new PowerKernel({
      paths,
      db,
      keychain: new KeychainStore(new InMemoryKeychainBackend()),
      logger,
    });

    kernel.ctx.daos.sessions.upsertSession({
      sessionId: 'chat:main',
      shortId: null,
      sessionKey: 'chat:main',
      scopeType: 'global',
      title: 'Main',
    });
    kernel.ctx.daos.sessions.createTaskRun({
      runId: 'run_crashed',
      sessionId: 'chat:main',
      triggerSource: 'dingtalk_chat',
      ownerPid: 888888,
    });

    const bootRes = await kernel.boot({ skipCrashCheck: true });
    expect(bootRes.interruptedRuns.map((r) => r.run_id)).toEqual(['run_crashed']);

    kernel.ctx.flightRecorder.record({
      sessionId: 'chat:main',
      runId: 'run_crashed',
      moduleId: 'agent-runtime',
      kind: 'tool_exec',
      summary: 'leaked sk-proj-1234567890abcdefghijklmnop',
      durationMs: 42,
    });
    const entries = kernel.ctx.flightRecorder.readEntries('run_crashed');
    expect(entries).toHaveLength(1);
    expect(entries[0]?.summary).toContain('[REDACTED:OPENAI_KEY:');
    await kernel.shutdown();
  });
});
