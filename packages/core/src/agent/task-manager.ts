import { ulid } from 'ulid';
import { HubError, type ModelTier } from '@powerstation/shared';
import type { TaskRunRow } from '../db/index.js';
import type { KernelContext } from '../kernel/power-kernel.js';
import type { ApprovalService } from '../security/approval-service.js';
import type { AuditLogService } from '../security/audit-log.js';
import type { AgentLoop, AgentRunOutput } from './loop.js';

interface ActiveRunEntry {
  runId: string;
  sessionId: string;
  controller: AbortController;
  promise: Promise<AgentRunOutput>;
}

/**
 * T1.10 TaskManager：
 * - 单 Session 串行锁、短号分配（#1, #2...）
 * - AbortController 瞬时 /stop（<500ms）
 * - 全局急停 Kill Switch（持久化 system_halted + 取消全部审批 + 终止全部在跑任务）
 */
export class TaskManager {
  private readonly ctx: KernelContext;
  private readonly agentLoop: AgentLoop;
  private readonly approvalService: ApprovalService;
  private readonly auditLog: AuditLogService;
  private readonly activeByRunId = new Map<string, ActiveRunEntry>();
  private readonly activeRunBySession = new Map<string, string>();

  constructor(params: {
    ctx: KernelContext;
    agentLoop: AgentLoop;
    approvalService: ApprovalService;
    auditLog: AuditLogService;
  }) {
    this.ctx = params.ctx;
    this.agentLoop = params.agentLoop;
    this.approvalService = params.approvalService;
    this.auditLog = params.auditLog;
  }

  ensureSession(params: {
    sessionId: string;
    title: string;
    scopeType?: 'global' | 'project' | 'task';
    projectId?: string | null;
  }) {
    const existing = this.ctx.daos.sessions.getById(params.sessionId);
    if (existing) return existing;
    const shortId =
      params.sessionId === 'chat:main' ? null : this.ctx.daos.sessions.allocateNextShortId();
    return this.ctx.daos.sessions.upsertSession({
      sessionId: params.sessionId,
      shortId,
      sessionKey: params.sessionId,
      scopeType: params.scopeType ?? (params.sessionId === 'chat:main' ? 'global' : 'task'),
      projectId: params.projectId ?? null,
      title: params.title,
    });
  }

  startTask(params: {
    sessionId: string;
    title?: string;
    userText: string;
    triggerSource: TaskRunRow['trigger_source'];
    preferredTier?: ModelTier;
    overrideAlias?: string;
    worktreePath?: string;
    tainted?: boolean;
  }): { runId: string; promise: Promise<AgentRunOutput> } {
    if (this.ctx.daos.systemKv.getJson<boolean>('system_halted') === true) {
      throw new HubError('SYS_KILL_SWITCH_ACTIVE', 'Global Kill Switch is active.', 503);
    }

    if (this.activeRunBySession.has(params.sessionId)) {
      throw new HubError(
        'AR_SESSION_BUSY',
        `Session "${params.sessionId}" already has an active run.`,
        409,
      );
    }

    this.ensureSession({
      sessionId: params.sessionId,
      title: params.title ?? params.userText.slice(0, 48),
    });

    const runId = `run_${ulid()}`;
    this.ctx.daos.sessions.createTaskRun({
      runId,
      sessionId: params.sessionId,
      triggerSource: params.triggerSource,
      startingTier: params.preferredTier ?? 'L2',
      ownerPid: process.pid,
    });

    const controller = new AbortController();
    const promise = this.agentLoop
      .run({
        sessionId: params.sessionId,
        runId,
        userText: params.userText,
        ...(params.preferredTier ? { preferredTier: params.preferredTier } : {}),
        ...(params.overrideAlias ? { overrideAlias: params.overrideAlias } : {}),
        ...(params.worktreePath ? { worktreePath: params.worktreePath } : {}),
        ...(params.tainted !== undefined ? { tainted: params.tainted } : {}),
        abortSignal: controller.signal,
      })
      .finally(() => {
        this.activeByRunId.delete(runId);
        if (this.activeRunBySession.get(params.sessionId) === runId) {
          this.activeRunBySession.delete(params.sessionId);
        }
      });

    this.activeByRunId.set(runId, { runId, sessionId: params.sessionId, controller, promise });
    this.activeRunBySession.set(params.sessionId, runId);
    return { runId, promise };
  }

  stopTask(runIdOrSessionId: string): boolean {
    const direct = this.activeByRunId.get(runIdOrSessionId);
    const runId = direct ? direct.runId : this.activeRunBySession.get(runIdOrSessionId);
    if (!runId) return false;
    const entry = this.activeByRunId.get(runId);
    if (!entry) return false;
    entry.controller.abort();
    return true;
  }

  stopAllTasks(): number {
    let count = 0;
    for (const entry of this.activeByRunId.values()) {
      entry.controller.abort();
      count += 1;
    }
    return count;
  }

  listActiveRunIds(): string[] {
    return Array.from(this.activeByRunId.keys());
  }

  async setKillSwitch(active: boolean): Promise<{
    active: boolean;
    abortedRuns: number;
    cancelledApprovals: number;
  }> {
    this.ctx.daos.systemKv.setJson('system_halted', active);
    let abortedRuns = 0;
    let cancelledApprovals = 0;

    if (active) {
      abortedRuns = this.stopAllTasks();
      cancelledApprovals = await this.approvalService.cancelAllPendingForKillSwitch();
    }

    this.auditLog.record({
      eventType: 'CONFIG_CHANGED',
      actor: 'admin_ui',
      actionSummary: active ? 'Global Kill Switch ACTIVATED' : 'Global Kill Switch RELEASED',
      decision: active ? 'DENY' : 'ALLOW',
    });

    await this.ctx.eventBus.emit('system.killswitch', {
      active,
      triggeredAtMs: Date.now(),
      killedPids: [],
      cancelledApprovals,
    });

    return { active, abortedRuns, cancelledApprovals };
  }
}
