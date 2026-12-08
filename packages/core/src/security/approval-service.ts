import crypto from 'node:crypto';
import { ulid } from 'ulid';
import {
  HubError,
  type ApprovalChannelCardRef,
  type ApprovalDecisionInput,
  type ApprovalRequest,
  type ApprovalStatus,
} from '@powerstation/shared';
import type { ApprovalRow } from '../db/index.js';
import type { KernelContext } from '../kernel/power-kernel.js';
import type { AuditLogService } from './audit-log.js';

export interface ApprovalResolution {
  approvalId: string;
  status: ApprovalStatus;
  userInstruction?: string;
}

function rowToContract(row: ApprovalRow): ApprovalRequest {
  const cards = JSON.parse(row.channel_cards_json) as ApprovalChannelCardRef[];
  const channelId = row.approver_channel_id as ApprovalRequest['approverChannelId'];
  const decidedBy: ApprovalRequest['decidedBy'] =
    row.approver_channel_id === 'web'
      ? 'web_console'
      : (row.approver_channel_id as ApprovalRequest['decidedBy']);

  return {
    approvalId: row.approval_id,
    runId: row.run_id,
    sessionId: row.session_id,
    stepIndex: row.step_index,
    toolName: row.tool_name,
    toolCallId: row.tool_call_id,
    argsSha256: row.args_sha256,
    riskLevel: row.risk_level,
    policyRuleId: row.policy_rule_id,
    summaryMarkdown: row.summary_markdown,
    channelCards: cards,
    status: row.status,
    approverChannelId:
      channelId === 'dingtalk' || channelId === 'feishu' || channelId === 'wecom' || channelId === 'web'
        ? channelId
        : null,
    decidedBy,
    approverStaffId: row.approver_staff_id,
    userInstruction: row.user_instruction,
    createdAtMs: row.created_at_ms,
    expiresAtMs: row.expires_at_ms,
    decidedAtMs: row.decided_at_ms,
  };
}

/**
 * FR-SEC-03 / ARCH-MOD-01 审批状态机服务：
 * - 零直接 import 任何具体渠道模块，仅通过 PowerKernel EventBus 与 ModuleRegistry.getChannel() 派发
 * - 强校验 hub.yaml owner_identities[channelId] 白名单 + SQLite CAS 乐观锁 + args_sha256 防 TOCTOU
 * - 拍板后立即广播 approval.updated 实现 <500ms 多端联动锁卡
 */
export class ApprovalService {
  private readonly ctx: KernelContext;
  private readonly audit: AuditLogService;
  private readonly waiters = new Map<string, (res: ApprovalResolution) => void>();
  private watchdogTimer: NodeJS.Timeout | null = null;

  constructor(ctx: KernelContext, audit: AuditLogService) {
    this.ctx = ctx;
    this.audit = audit;
  }

  startWatchdog(intervalMs = 30_000): void {
    if (this.watchdogTimer) return;
    void this.runTimeoutWatchdogTick();
    this.watchdogTimer = setInterval(() => {
      void this.runTimeoutWatchdogTick();
    }, intervalMs);
    this.watchdogTimer.unref?.();
  }

  stopWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  async createAndDispatch(params: {
    runId: string;
    sessionId: string;
    shortId: string | null;
    stepIndex: number;
    toolName: string;
    toolCallId: string;
    canonicalArgs: Record<string, unknown>;
    riskLevel: 'MEDIUM' | 'HIGH' | 'CRITICAL';
    policyRuleId: string;
    summaryMarkdown: string;
    ttlMs?: number;
  }): Promise<{ request: ApprovalRequest; waitForDecision: () => Promise<ApprovalResolution> }> {
    const approvalId = `apr_${ulid()}`;
    const canonicalArgsJson = JSON.stringify(params.canonicalArgs);
    const argsSha256 = crypto.createHash('sha256').update(canonicalArgsJson).digest('hex');

    const policy = this.ctx.configBus.getPolicyConfig();
    const ttlMs = params.ttlMs ?? policy.approval.timeout_seconds * 1000;

    const row = this.ctx.daos.approvals.create({
      approvalId,
      runId: params.runId,
      sessionId: params.sessionId,
      stepIndex: params.stepIndex,
      toolName: params.toolName,
      toolCallId: params.toolCallId,
      canonicalArgsJson,
      argsSha256,
      riskLevel: params.riskLevel,
      policyRuleId: params.policyRuleId,
      summaryMarkdown: params.summaryMarkdown,
      ttlMs,
    });

    const contract = rowToContract(row);
    const hubCfg = this.ctx.configBus.getHubConfig();
    const targetChannels =
      params.riskLevel === 'CRITICAL'
        ? hubCfg.channels.p0_broadcast
        : [hubCfg.channels.default_notify];

    const deliveredCards: ApprovalChannelCardRef[] = [];
    for (const chId of targetChannels) {
      const adapter = this.ctx.registry.getChannel(chId);
      if (!adapter) continue;
      const ownerIds = hubCfg.owner_identities[chId] ?? [];
      const spaceId = ownerIds[0] ?? 'default_owner';
      try {
        const res = await adapter.deliverApproval(
          { spaceType: 'dm', spaceId },
          {
            request: contract,
            shortId: params.shortId,
            targetSpaces: [{ channelId: chId, spaceType: 'dm', spaceId }],
          },
        );
        deliveredCards.push({ channelId: chId, spaceId, cardId: res.cardId });
      } catch (err) {
        this.ctx.logger.warn('approval-service', `Failed to deliver approval card to "${chId}"`, {
          approvalId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (deliveredCards.length > 0) {
      this.ctx.daos.approvals.updateChannelCards(approvalId, deliveredCards);
      contract.channelCards = deliveredCards;
    }

    this.audit.record({
      eventType: 'POLICY_APPROVAL_REQ',
      runId: params.runId,
      sessionId: params.sessionId,
      actor: 'agent_loop',
      toolName: params.toolName,
      actionSummary: `Requested Tier 1 approval for ${params.toolName}`,
      argsRedactedJson: canonicalArgsJson,
      argsSha256,
      policyTier: 1,
      policyRuleId: params.policyRuleId,
      decision: 'ASK',
      approvalId,
    });

    const decisionPromise = new Promise<ApprovalResolution>((resolve) => {
      this.waiters.set(approvalId, resolve);
    });
    const waitForDecision = () => decisionPromise;

    await this.ctx.eventBus.emit('approval.requested', {
      request: contract,
      shortId: params.shortId,
      targetSpaces: deliveredCards.map((c) => ({
        channelId: c.channelId,
        spaceType: 'dm',
        spaceId: c.spaceId,
      })),
    });

    return { request: contract, waitForDecision };
  }

  /**
   * 统一审批拍板入口（钉钉 / 飞书 / 企微 / Web 后台共用）：
   * 1. 强校验 owner_identities[channelId] 白名单
   * 2. SQLite 原子 CAS（并发双击仅首次成功）
   * 3. 核对 args_sha256 防 TOCTOU
   * 4. 广播 approval.updated 联动锁定全端卡片并唤醒挂起 Promise
   */
  async decide(input: ApprovalDecisionInput, nowMs = Date.now()): Promise<ApprovalRequest> {
    const channelId = input.source === 'web_console' ? 'web' : input.source;

    if (channelId !== 'web') {
      const hubCfg = this.ctx.configBus.getHubConfig();
      const whitelist = hubCfg.owner_identities[channelId] ?? [];
      if (!whitelist.includes(input.operatorId)) {
        this.audit.record({
          eventType: 'POLICY_DENY',
          actor: `${channelId}:${input.operatorId}`,
          actionSummary: `Unauthorized approval attempt on ${input.approvalId}`,
          decision: 'DENY',
          approvalId: input.approvalId,
        });
        throw new HubError(
          'AUTH_OWNER_MISMATCH',
          `Operator "${input.operatorId}" is not authorized in owner_identities.${channelId}`,
          403,
        );
      }
    }

    const existing = this.ctx.daos.approvals.getById(input.approvalId);
    if (!existing) {
      throw new HubError('CFG_VALIDATION_FAILED', `Approval "${input.approvalId}" not found`, 404);
    }

    // Verify args_sha256 integrity (anti-TOCTOU)
    const recomputedHash = crypto
      .createHash('sha256')
      .update(existing.canonical_args_json)
      .digest('hex');
    if (recomputedHash !== existing.args_sha256) {
      throw new HubError(
        'SEC_SANDBOX_VIOLATION',
        `TOCTOU hash mismatch for approval "${input.approvalId}"`,
        409,
      );
    }

    const nextStatus =
      input.decision === 'approve'
        ? 'APPROVED_EXECUTING'
        : input.decision === 'revise'
          ? 'REVISED_REPLANNING'
          : 'REJECTED';

    const won = this.ctx.daos.approvals.casDecide({
      approvalId: input.approvalId,
      nextStatus,
      approverChannelId: channelId,
      approverStaffId: input.operatorId,
      userInstruction: input.operatorInstruction ?? null,
      nowMs,
    });

    if (!won) {
      const latest = this.ctx.daos.approvals.getById(input.approvalId);
      if (latest && latest.expires_at_ms <= nowMs && latest.status === 'PENDING') {
        await this.runTimeoutWatchdogTick(nowMs);
        throw new HubError('SEC_APPROVAL_EXPIRED', `Approval "${input.approvalId}" has expired`, 410);
      }
      throw new HubError(
        'SEC_APPROVAL_CONFLICT',
        `Approval "${input.approvalId}" was already decided (${latest?.status ?? 'UNKNOWN'})`,
        409,
      );
    }

    const updated = this.ctx.daos.approvals.getById(input.approvalId)!;

    this.audit.record({
      eventType: 'APPROVAL_DECISION',
      runId: updated.run_id,
      sessionId: updated.session_id,
      actor: `${input.source}:${input.operatorId}`,
      toolName: updated.tool_name,
      actionSummary: `Approval ${input.approvalId} -> ${nextStatus}`,
      decision: input.decision === 'approve' ? 'APPROVED' : 'REJECTED',
      approvalId: updated.approval_id,
      approverStaffId: input.operatorId,
    });

    await this.ctx.eventBus.emit('approval.updated', {
      approvalId: updated.approval_id,
      sessionId: updated.session_id,
      runId: updated.run_id,
      status: updated.status,
      decidedBy: input.source,
      ...(input.operatorInstruction !== undefined
        ? { userInstruction: input.operatorInstruction }
        : {}),
    });

    const resolver = this.waiters.get(input.approvalId);
    if (resolver) {
      this.waiters.delete(input.approvalId);
      resolver({
        approvalId: updated.approval_id,
        status: updated.status,
        ...(input.operatorInstruction !== undefined
          ? { userInstruction: input.operatorInstruction }
          : {}),
      });
    }

    return rowToContract(updated);
  }

  async runTimeoutWatchdogTick(nowMs = Date.now()): Promise<number> {
    const expired = this.ctx.daos.approvals.expirePending(nowMs);
    for (const row of expired) {
      this.audit.record({
        eventType: 'APPROVAL_DECISION',
        runId: row.run_id,
        sessionId: row.session_id,
        actor: 'timeout_watchdog',
        toolName: row.tool_name,
        actionSummary: `Approval ${row.approval_id} expired after 30min`,
        decision: 'EXPIRED',
        approvalId: row.approval_id,
      });

      await this.ctx.eventBus.emit('approval.updated', {
        approvalId: row.approval_id,
        sessionId: row.session_id,
        runId: row.run_id,
        status: 'EXPIRED',
        decidedBy: 'timeout_watchdog',
      });

      const resolver = this.waiters.get(row.approval_id);
      if (resolver) {
        this.waiters.delete(row.approval_id);
        resolver({ approvalId: row.approval_id, status: 'EXPIRED' });
      }
    }
    return expired.length;
  }

  async cancelAllPendingForKillSwitch(nowMs = Date.now()): Promise<number> {
    const pending = this.ctx.daos.approvals.list('PENDING', 200);
    const count = this.ctx.daos.approvals.cancelAllPending(nowMs);
    for (const row of pending) {
      await this.ctx.eventBus.emit('approval.updated', {
        approvalId: row.approval_id,
        sessionId: row.session_id,
        runId: row.run_id,
        status: 'CANCELLED',
        decidedBy: 'kill_switch',
      });
      const resolver = this.waiters.get(row.approval_id);
      if (resolver) {
        this.waiters.delete(row.approval_id);
        resolver({ approvalId: row.approval_id, status: 'CANCELLED' });
      }
    }
    return count;
  }
}
