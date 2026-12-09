import type {
  ApprovalIntent,
  ApprovalRequest,
  DashboardIntent,
  DingTalkConfig,
  StreamUpdateIntent,
} from '@powerstation/shared';
import {
  isCardFallbackTriggerError,
  MarkdownFallbackManager,
} from './markdown-fallback.js';
import type { DingTalkOpenApiClient } from './openapi-client.js';
import { CardStreamThrottler, PerCardSerialQueue } from './stream-throttler.js';

export function buildStreamCardParams(intent: StreamUpdateIntent): Record<string, unknown> {
  const colorMap: Record<StreamUpdateIntent['phase'], string> = {
    running: 'blue',
    waiting_approval: 'orange',
    interrupted: 'orange',
    completed: 'green',
    failed: 'red',
    cancelled: 'grey',
  };

  const traceMd =
    intent.traceLines.length > 4
      ? `> 省略前 ${intent.traceLines.length - 4} 步...\n${intent.traceLines.slice(-4).join('\n')}`
      : intent.traceLines.join('\n');

  return {
    header_title: intent.shortId ? `[${intent.shortId}] ${intent.title}` : intent.title,
    header_tag: intent.statusLabel,
    header_color: colorMap[intent.phase],
    trace_expanded: !intent.isFinal,
    trace_summary: intent.traceSummary ?? '🔧 正在执行...',
    trace_md: traceMd,
    content: intent.contentMarkdown,
    has_artifact: false,
    artifact_md: '',
    meta_footer: intent.metaFooter ?? '',
    is_running: intent.phase === 'running',
    is_interrupted: intent.phase === 'interrupted',
    show_ide_btn: Boolean(intent.worktreePath),
    session_id: intent.sessionId,
    task_short_id: intent.shortId ?? '',
    run_id: intent.runId,
    worktree_path: intent.worktreePath ?? '',
  };
}

export function buildApprovalCardParams(
  request: ApprovalRequest,
  shortId: string | null,
): Record<string, unknown> {
  const disabled = request.status !== 'PENDING';
  const color =
    request.status === 'PENDING'
      ? request.riskLevel === 'CRITICAL' || request.riskLevel === 'HIGH'
        ? 'red'
        : 'orange'
      : request.status === 'EXECUTED'
        ? 'green'
        : request.status === 'APPROVED_EXECUTING'
          ? 'blue'
          : 'grey';

  const badgeMap: Record<ApprovalRequest['status'], string> = {
    PENDING: '🔴 高危审批 · Tier 1',
    APPROVED_EXECUTING: '⏳ 已批准 · 执行中',
    EXECUTED: '✅ 已批准并执行完成',
    FAILED: '❌ 执行失败',
    REJECTED: '🚫 已拒绝',
    REVISED_REPLANNING: '✏️ 已按补充指令重做',
    EXPIRED: '⏱️ 已超时自动安全拒绝',
    CANCELLED: '🛑 已取消',
  };

  return {
    risk_level: `TIER1_${request.riskLevel}`,
    risk_color: color,
    risk_badge: badgeMap[request.status],
    task_ref: shortId ? `[${shortId}] ${request.sessionId}` : request.sessionId,
    action_title: `执行高危工具: ${request.toolName}`,
    action_detail_md: request.summaryMarkdown,
    expires_at_text: `⏰ ${new Date(request.expiresAtMs).toISOString().slice(11, 16)} UTC 超时自动安全拒绝`,
    approval_status: request.status,
    actions_disabled: disabled,
    result_banner_md: request.userInstruction ? `**补充说明**：${request.userInstruction}` : '',
    approval_id: request.approvalId,
    session_id: request.sessionId,
    run_id: request.runId,
  };
}

/**
 * 渐进式钉钉卡片渲染器（FR-DT-02 / FR-DT-05）：
 * - Stage 0（零模板配置）：自动走 Markdown 降级通道
 * - Stage 1/2（配置模板后）：优先高级版互动卡片，单聊报错自动降级 Markdown + 10min 冷却自愈
 */
export class DingTalkCardRenderer {
  private readonly client: DingTalkOpenApiClient;
  private readonly config: DingTalkConfig;
  public readonly queue: PerCardSerialQueue;
  public readonly throttler: CardStreamThrottler;
  public readonly fallback: MarkdownFallbackManager;
  private readonly activeCards = new Set<string>();
  private readonly degradedRuns = new Set<string>();

  constructor(params: {
    client: DingTalkOpenApiClient;
    config: DingTalkConfig;
    windowMs?: number;
  }) {
    this.client = params.client;
    this.config = params.config;
    this.queue = new PerCardSerialQueue();
    this.fallback = new MarkdownFallbackManager();
    this.throttler = new CardStreamThrottler({
      client: params.client,
      queue: this.queue,
      ...(params.windowMs !== undefined ? { windowMs: params.windowMs } : {}),
      onDegrade: (outTrackId) => {
        this.degradedRuns.add(outTrackId);
        this.fallback.triggerCooldown();
      },
    });
  }

  async renderStreamUpdate(
    space: { spaceType: 'IM_ROBOT' | 'IM_GROUP'; spaceId: string },
    intent: StreamUpdateIntent,
  ): Promise<{ cardId?: string; msgId?: string; degraded: boolean }> {
    const outTrackId = `stream:${intent.runId}`;
    const tplId = this.config.templates.ai_stream_card.trim();
    const shouldDegrade =
      !tplId ||
      this.degradedRuns.has(outTrackId) ||
      (space.spaceType === 'IM_ROBOT' && this.fallback.isInCooldown());

    if (shouldDegrade) {
      if (!this.degradedRuns.has(outTrackId) && !intent.isFinal) {
        this.degradedRuns.add(outTrackId);
        const startMsg = this.fallback.renderStreamStartMarkdown(intent);
        const res = await this.client.sendRobotMarkdown({
          spaceType: space.spaceType,
          spaceId: space.spaceId,
          ...startMsg,
        });
        return {
          ...(res.processQueryKey !== undefined ? { msgId: res.processQueryKey } : {}),
          degraded: true,
        };
      }
      if (intent.isFinal) {
        this.degradedRuns.delete(outTrackId);
        const finalMsg = this.fallback.renderStreamFinalMarkdown(intent);
        const res = await this.client.sendRobotMarkdown({
          spaceType: space.spaceType,
          spaceId: space.spaceId,
          ...finalMsg,
        });
        return {
          ...(res.processQueryKey !== undefined ? { msgId: res.processQueryKey } : {}),
          degraded: true,
        };
      }
      return { degraded: true };
    }

    if (!this.activeCards.has(outTrackId)) {
      try {
        await this.queue.enqueue(outTrackId, () =>
          this.client.createAndDeliver({
            cardTemplateId: tplId,
            outTrackId,
            spaceType: space.spaceType,
            spaceId: space.spaceId,
            cardParamMap: buildStreamCardParams(intent),
          }),
        );
        this.activeCards.add(outTrackId);
      } catch (err) {
        if (isCardFallbackTriggerError(err)) {
          if (space.spaceType === 'IM_ROBOT') this.fallback.triggerCooldown();
          this.degradedRuns.add(outTrackId);
          const msg = intent.isFinal
            ? this.fallback.renderStreamFinalMarkdown(intent)
            : this.fallback.renderStreamStartMarkdown(intent);
          const res = await this.client.sendRobotMarkdown({
            spaceType: space.spaceType,
            spaceId: space.spaceId,
            ...msg,
          });
          return {
            ...(res.processQueryKey !== undefined ? { msgId: res.processQueryKey } : {}),
            degraded: true,
          };
        }
        throw err;
      }
    }

    if (intent.isFinal) {
      this.activeCards.delete(outTrackId);
      await this.throttler.finalize({
        outTrackId,
        finalContent: intent.contentMarkdown,
        finalInstanceParams: buildStreamCardParams(intent),
        isError: intent.phase === 'failed',
      });
    } else {
      this.throttler.pushContent(outTrackId, intent.contentMarkdown);
      if (intent.traceLines.length > 0 || intent.traceSummary) {
        this.throttler.pushTrace(outTrackId, buildStreamCardParams(intent));
      }
    }

    return { cardId: outTrackId, degraded: false };
  }

  async deliverApproval(
    space: { spaceType: 'IM_ROBOT' | 'IM_GROUP'; spaceId: string },
    intent: ApprovalIntent,
  ): Promise<{ cardId: string; degraded: boolean }> {
    const outTrackId = `appr:${intent.request.approvalId}`;
    const tplId = this.config.templates.approval_card.trim();
    const shouldDegrade =
      !tplId || (space.spaceType === 'IM_ROBOT' && this.fallback.isInCooldown());

    if (shouldDegrade) {
      const md = this.fallback.renderApprovalMarkdown(intent.request, intent.shortId);
      const res = await this.client.sendRobotMarkdown({
        spaceType: space.spaceType,
        spaceId: space.spaceId,
        ...md,
      });
      return { cardId: res.processQueryKey ?? outTrackId, degraded: true };
    }

    try {
      await this.queue.enqueue(outTrackId, () =>
        this.client.createAndDeliver({
          cardTemplateId: tplId,
          outTrackId,
          spaceType: space.spaceType,
          spaceId: space.spaceId,
          cardParamMap: buildApprovalCardParams(intent.request, intent.shortId),
        }),
      );
      return { cardId: outTrackId, degraded: false };
    } catch (err) {
      if (isCardFallbackTriggerError(err)) {
        if (space.spaceType === 'IM_ROBOT') this.fallback.triggerCooldown();
        const md = this.fallback.renderApprovalMarkdown(intent.request, intent.shortId);
        const res = await this.client.sendRobotMarkdown({
          spaceType: space.spaceType,
          spaceId: space.spaceId,
          ...md,
        });
        return { cardId: res.processQueryKey ?? outTrackId, degraded: true };
      }
      throw err;
    }
  }

  async updateApprovalCard(cardId: string, request: ApprovalRequest): Promise<void> {
    if (!this.config.templates.approval_card.trim() || !cardId.startsWith('appr:')) {
      return;
    }
    await this.queue.enqueue(cardId, () =>
      this.client.updateCardInstance({
        outTrackId: cardId,
        cardParamMap: buildApprovalCardParams(request, null),
      }),
    );
  }

  async renderDashboard(
    space: { spaceType: 'IM_ROBOT' | 'IM_GROUP'; spaceId: string },
    intent: DashboardIntent,
  ): Promise<{ cardId?: string; degraded: boolean }> {
    const outTrackId = `dash:${intent.viewMode.toLowerCase()}:${Date.now()}`;
    const tplId = this.config.templates.dashboard_card.trim();
    if (!tplId || (space.spaceType === 'IM_ROBOT' && this.fallback.isInCooldown())) {
      const title = typeof intent.payload.title === 'string'
        ? intent.payload.title
        : intent.viewMode === 'COST' ? '💰 额度与账单' : '📋 任务总览';
      const body = typeof intent.payload.bodyMarkdown === 'string'
        ? intent.payload.bodyMarkdown
        : '';
      const text = `### ${title}${body ? `\n\n${body}` : ''}`;
      await this.client.sendRobotMarkdown({
        spaceType: space.spaceType,
        spaceId: space.spaceId,
        title: intent.viewMode === 'COST' ? '模型额度与账单' : '并发任务总览',
        text,
      });
      return { degraded: true };
    }

    await this.queue.enqueue(outTrackId, () =>
      this.client.createAndDeliver({
        cardTemplateId: tplId,
        outTrackId,
        spaceType: space.spaceType,
        spaceId: space.spaceId,
        cardParamMap: {
          view_mode: intent.viewMode,
          ...intent.payload,
        },
      }),
    );
    return { cardId: outTrackId, degraded: false };
  }
}
