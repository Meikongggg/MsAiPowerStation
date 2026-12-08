import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CanonicalChunk, ModelGateway, ModelGatewayRequest, QuotaSnapshot } from '@powerstation/shared';
import { openHubDatabase, runMigrations, type SqliteDb } from '../db/index.js';
import { PowerKernel } from '../kernel/index.js';
import { ToolsCoreModule } from '../modules/tools-core/index.js';
import {
  ApprovalService,
  AuditLogService,
  PolicyGuard,
  runInSeatbelt,
  SecretRedactor,
} from '../security/index.js';
import { initDefaultConfigs } from '../storage/fs-ssot.js';
import { InMemoryKeychainBackend, KeychainStore } from '../storage/keychain.js';
import { HubLogger } from '../storage/logger.js';
import type { HubPaths } from '../storage/paths.js';
import { AgentLoop, TaskManager } from './index.js';

class ScriptedModelGateway implements ModelGateway {
  private turn = 0;
  constructor(private readonly turns: CanonicalChunk[][]) {}

  async *stream(_req: ModelGatewayRequest): AsyncIterable<CanonicalChunk> {
    const chunks = this.turns[this.turn] ?? [{ type: 'done', finishReason: 'stop' }];
    this.turn += 1;
    for (const c of chunks) {
      yield c;
    }
  }

  async getQuotaSnapshot(): Promise<QuotaSnapshot> {
    return {
      capturedAtMs: Date.now(),
      cli: {
        codex: { status: 'NOT_FOUND', usedIn5hWindow: 0, usedInWeek: 0, cooldownUntilMs: null },
        gemini: { status: 'NOT_FOUND', usedToday: 0, cooldownUntilMs: null },
      },
      api: {
        todayCostUsd: 0,
        dailySoftLimitUsd: 4,
        dailyHardLimitUsd: 5,
        cacheSavedTodayUsd: 0,
        budgetAlertLevel: 'NORMAL',
        byChannel: {},
      },
    };
  }
}

describe('T1.10 AgentLoop, TaskManager & tools-core process group kill', () => {
  let tmpDir: string;
  let paths: HubPaths;
  let db: SqliteDb;
  let logger: HubLogger;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msai-t110-'));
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

  it('auto-executes Tier 0 list_dir, suspends on Tier 1 run_shell, and resumes after approval', async () => {
    const kc = new KeychainStore(new InMemoryKeychainBackend());
    const kernel = new PowerKernel({ paths, db, keychain: kc, logger });
    kernel.registerModule(new ToolsCoreModule({ allowDirectShellInTest: true }));
    await kernel.boot({ skipCrashCheck: true });

    const redactor = new SecretRedactor(() => kc.getLoadedSecretValues());
    const audit = new AuditLogService(kernel.ctx.daos.auditLog, redactor);
    const policyGuard = new PolicyGuard(kernel.ctx.configBus.getPolicyConfig());
    const approvalService = new ApprovalService(kernel.ctx, audit);

    const outFile = path.join(tmpDir, 'approved_out.txt');
    const gateway = new ScriptedModelGateway([
      // Turn 1: Tier 0 list_dir
      [
        { type: 'tool_call_complete', callId: 'c1', toolName: 'list_dir', argsJson: JSON.stringify({ path: tmpDir }) },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      // Turn 2: Tier 1 run_shell with redirection
      [
        {
          type: 'tool_call_complete',
          callId: 'c2',
          toolName: 'run_shell',
          argsJson: JSON.stringify({ command: `echo hello_hub > "${outFile}"` }),
        },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      // Turn 3: Final response
      [
        { type: 'text_delta', text: '文件已写入完成！' },
        { type: 'done', finishReason: 'stop' },
      ],
    ]);

    const loop = new AgentLoop({
      ctx: kernel.ctx,
      modelGateway: gateway,
      policyGuard,
      approvalService,
      auditLog: audit,
      redactor,
    });
    const tm = new TaskManager({ ctx: kernel.ctx, agentLoop: loop, approvalService, auditLog: audit });

    // Auto-approve when approval.requested fires
    kernel.ctx.eventBus.on('approval.requested', async (intent) => {
      await approvalService.decide({
        approvalId: intent.request.approvalId,
        decision: 'approve',
        source: 'web_console',
        operatorId: 'local_admin',
      });
    });

    const { promise } = tm.startTask({
      sessionId: 'chat:main',
      userText: '列出目录并写入测试文件',
      triggerSource: 'dingtalk_chat',
    });

    const result = await promise;
    expect(result.status).toBe('COMPLETED');
    expect(result.finalMarkdown).toBe('文件已写入完成！');
    expect(fs.readFileSync(outFile, 'utf8').trim()).toBe('hello_hub');

    await kernel.shutdown();
  });

  it('kills entire detached process group (including grandchild sleep) on abort within 500ms', async () => {
    const pidFile = path.join(tmpDir, 'grandchild.pid');
    const ac = new AbortController();

    const runPromise = runInSeatbelt({
      command: '/bin/sh',
      args: ['-c', `sleep 30 & echo $! > "${pidFile}"; wait`],
      sandboxDir: paths.sandboxDir,
      writableDir: tmpDir,
      runId: 'run_pgid_test',
      timeoutMs: 10_000,
      abortSignal: ac.signal,
      allowDirectProcessGroupForNestedSandboxTest: true,
    });

    // Wait briefly for grandchild PID to be written
    const deadline = Date.now() + 3000;
    while (
      (!fs.existsSync(pidFile) || fs.readFileSync(pidFile, 'utf8').trim().length === 0) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const grandchildPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    expect(Number.isFinite(grandchildPid)).toBe(true);

    const abortStart = Date.now();
    ac.abort();
    const res = await runPromise;
    expect(res.aborted).toBe(true);
    expect(Date.now() - abortStart).toBeLessThan(500);

    // Verify grandchild process is completely dead (process.kill(pid, 0) throws ESRCH)
    await new Promise((r) => setTimeout(r, 50));
    let alive = true;
    try {
      process.kill(grandchildPid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });
});
