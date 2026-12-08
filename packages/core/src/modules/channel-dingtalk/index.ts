import {
  ChannelCardActionSchema,
  DingTalkConfigSchema,
  HubError,
  type ApprovalIntent,
  type ApprovalRequest,
  type ChannelAdapter,
  type ChannelCapabilities,
  type ChannelCardAction,
  type ConfigFieldUiMeta,
  type ConsoleExtension,
  type DashboardIntent,
  type DingTalkCardCallbackEvent,
  type DingTalkConfig,
  type InboundMessage,
  type ModuleRuntimeStatus,
  type PowerModule,
  type PowerModuleManifest,
  type StreamUpdateIntent,
} from '@powerstation/shared';
import type { KernelContext } from '../../kernel/power-kernel.js';
import { DingTalkCardRenderer } from './card-renderer.js';
import { DingTalkMediaClient } from './media-client.js';
import { DingTalkOpenApiClient, type FetchLike } from './openapi-client.js';
import { DingTalkSessionRouter } from './session-router.js';
import { DingTalkStreamClient, type StreamRobotMessagePayload } from './stream-client.js';

export { parseSlashCommand, type ParsedSlashCommand } from './slash-commands.js';
export { buildCostDashboardIntent } from './cost-formatter.js';
export { DingTalkSessionRouter, type RouteResult } from './session-router.js';
export { DingTalkOpenApiClient, serializeCardParams } from './openapi-client.js';
export { DingTalkCardRenderer } from './card-renderer.js';
export { MarkdownFallbackManager, parseFallbackApprovalReply } from './markdown-fallback.js';
export { CardStreamThrottler, PerCardSerialQueue } from './stream-throttler.js';

const DINGTALK_UI_META: ConfigFieldUiMeta[] = [
  {
    path: 'corp_id',
    label: 'CorpId（企业 ID）',
    description: '钉钉开放平台 -> 首页顶部获取的组织 CorpId',
    widget: 'text',
    group: 'dingtalk',
    order: 10,
    reloadMode: 'module_restart',
    monotonicTighten: 'none',
  },
  {
    path: 'app_key',
    label: 'Client ID (AppKey)',
    description: '企业内部应用 -> 凭证与基础信息中的 Client ID',
    widget: 'text',
    group: 'dingtalk',
    order: 20,
    reloadMode: 'module_restart',
    monotonicTighten: 'none',
  },
  {
    path: 'client_secret',
    label: 'Client Secret (AppSecret)',
    description: '写入 macOS Login Keychain (com.agent-hub.secrets)，不落盘明文',
    widget: 'secret-keychain',
    keychainAccount: 'dingtalk.client_secret',
    group: 'dingtalk',
    order: 30,
    reloadMode: 'module_restart',
    monotonicTighten: 'none',
  },
  {
    path: 'robot_code',
    label: 'Robot Code',
    description: '应用能力 -> 机器人中的 RobotCode（通常与 Client ID 一致）',
    widget: 'text',
    group: 'dingtalk',
    order: 40,
    reloadMode: 'module_restart',
    monotonicTighten: 'none',
  },
  {
    path: 'owner_staff_id',
    label: '主人钉钉 Staff ID（可选）',
    description: '你的企业成员 userId/staffId（审批白名单请在 hub 标签的 owner_identities.dingtalk 中填写）',
    widget: 'text',
    group: 'dingtalk',
    order: 45,
    reloadMode: 'hot_swap',
    monotonicTighten: 'none',
  },
  {
    path: 'monitor_group_id',
    label: '监控审批群 ID（可选）',
    description: '接收监控事件与审批广播的钉钉群 openConversationId，首轮单聊联调可留空',
    widget: 'text',
    group: 'dingtalk',
    order: 50,
    reloadMode: 'hot_swap',
    monotonicTighten: 'none',
  },
  {
    path: 'templates.ai_stream_card',
    label: 'AI 流式卡片模板 ID（可选）',
    description: '留空时自动降级为 Markdown 消息输出，无需先建卡片模板',
    widget: 'text',
    group: 'templates',
    order: 60,
    reloadMode: 'hot_swap',
    monotonicTighten: 'none',
  },
  {
    path: 'templates.approval_card',
    label: '高危审批卡片模板 ID（可选）',
    description: '留空时自动降级为 Markdown 引用回复审批',
    widget: 'text',
    group: 'templates',
    order: 70,
    reloadMode: 'hot_swap',
    monotonicTighten: 'none',
  },
  {
    path: 'templates.dashboard_card',
    label: '总览/账单卡片模板 ID（可选）',
    description: '留空时自动降级为 Markdown 文本输出',
    widget: 'text',
    group: 'templates',
    order: 80,
    reloadMode: 'hot_swap',
    monotonicTighten: 'none',
  },
];

export const DINGTALK_MANIFEST: PowerModuleManifest = {
  id: 'channel-dingtalk',
  name: 'DingTalk Channel',
  version: '0.1.0',
  kind: 'channel',
  dependencies: [],
  configDomain: 'dingtalk',
  reloadMode: 'module_restart',
  uiMeta: DINGTALK_UI_META,
};

/**
 * 标准 PowerModule + ChannelAdapter + ConsoleExtension：channel-dingtalk
 * 严守 ARCH-MOD-01：零跨模块直接 import，全经 KernelContext 与 @powerstation/shared 通信。
 */
export class DingTalkChannelModule
  implements PowerModule<KernelContext, DingTalkConfig>, ChannelAdapter
{
  public readonly manifest = DINGTALK_MANIFEST;
  public readonly configSchema = DingTalkConfigSchema;

  public readonly channelId = 'dingtalk' as const;
  public readonly inboundMode = 'websocket' as const;
  public readonly capabilities: ChannelCapabilities = {
    streamingMode: 'native_card_stream',
    maxCardBytes: 2867,
    supportsInlineInput: true,
    supportsNativeThread: false,
    supportsReaction: false,
  };

  private ctx: KernelContext | null = null;
  private config: DingTalkConfig = DingTalkConfigSchema.parse({});
  private openApi: DingTalkOpenApiClient | null = null;
  private renderer: DingTalkCardRenderer | null = null;
  private mediaClient: DingTalkMediaClient | null = null;
  private streamClient: DingTalkStreamClient | null = null;
  public router: DingTalkSessionRouter | null = null;

  private readonly messageHandlers = new Set<(msg: InboundMessage) => Promise<void>>();
  private readonly actionHandlers = new Set<(action: ChannelCardAction) => Promise<void>>();
  private readonly fetchFn: FetchLike | undefined;
  private readonly disableLiveStream: boolean;
  private unsubApprovalUpdated: (() => void) | null = null;

  constructor(options: { fetchFn?: FetchLike; disableLiveStream?: boolean } = {}) {
    this.fetchFn = options.fetchFn;
    this.disableLiveStream = options.disableLiveStream ?? false;
  }

  async init(ctx: KernelContext): Promise<void> {
    this.ctx = ctx;
    this.config = ctx.configBus.getDingTalkConfig();
    this.router = new DingTalkSessionRouter(ctx.daos.sessions);

    const appSecret = ctx.keychain.get('dingtalk.client_secret') ?? '';
    this.openApi = new DingTalkOpenApiClient({
      appKey: this.config.app_key,
      appSecret,
      robotCode: this.config.robot_code || this.config.app_key,
      ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
    });
    this.renderer = new DingTalkCardRenderer({
      client: this.openApi,
      config: this.config,
    });
    this.mediaClient = new DingTalkMediaClient({
      openApi: this.openApi,
      robotCode: this.config.robot_code || this.config.app_key,
      ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
    });
  }

  async start(): Promise<void> {
    if (!this.ctx) throw new HubError('SYS_INTERNAL_ERROR', 'channel-dingtalk not initialized', 500);

    this.ctx.registry.registerChannel(this);
    const consoleExt: ConsoleExtension = {
      moduleId: this.manifest.id,
      sectionTitle: '钉钉 Stream 通道',
      healthWidgetKey: 'dingtalk',
      getUiMeta: () => DINGTALK_UI_META,
      runDiagnostic: async () => this.runDiagnostic(),
    };
    this.ctx.registry.registerConsoleExtension(consoleExt);

    // 监听全端审批更新，在 <500ms 内同步锁定钉钉审批卡
    this.unsubApprovalUpdated = this.ctx.eventBus.on('approval.updated', async (ev) => {
      const row = this.ctx?.daos.approvals.getById(ev.approvalId);
      if (!row || !this.renderer) return;
      const cards = JSON.parse(row.channel_cards_json) as Array<{
        channelId: string;
        spaceId: string;
        cardId: string;
      }>;
      const dtCards = cards.filter((c) => c.channelId === 'dingtalk');
      for (const c of dtCards) {
        await this.renderer.updateApprovalCard(c.cardId, {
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
          channelCards: [],
          status: row.status,
          approverChannelId: (row.approver_channel_id as 'dingtalk' | 'feishu' | 'wecom' | 'web' | null) ?? null,
          decidedBy: ev.decidedBy ?? null,
          approverStaffId: row.approver_staff_id,
          userInstruction: row.user_instruction,
          createdAtMs: row.created_at_ms,
          expiresAtMs: row.expires_at_ms,
          decidedAtMs: row.decided_at_ms,
        });
      }
    });

    await this.startStream();
  }

  async startStream(): Promise<void> {
    if (this.disableLiveStream) return;
    const appSecret = this.ctx?.keychain.get('dingtalk.client_secret') ?? '';
    if (!this.config.app_key || !appSecret) {
      this.ctx?.logger.warn('channel-dingtalk', 'Missing app_key or dingtalk.client_secret; Stream idle.');
      return;
    }

    this.streamClient = new DingTalkStreamClient({
      clientId: this.config.app_key,
      clientSecret: appSecret,
      callbacks: {
        onRobotMessage: async (payload) => this.handleRawRobotMessage(payload),
        onCardCallback: async (ev) => this.handleRawCardCallback(ev),
      },
    });
    await this.streamClient.start();
  }

  async stopStream(): Promise<void> {
    if (this.streamClient) {
      await this.streamClient.stop();
      this.streamClient = null;
    }
  }

  async stop(_reason: string): Promise<void> {
    await this.stopStream();
    if (this.unsubApprovalUpdated) {
      this.unsubApprovalUpdated();
      this.unsubApprovalUpdated = null;
    }
    this.ctx?.registry.unregisterChannel(this.channelId);
    this.ctx?.registry.unregisterConsoleExtension(this.manifest.id);
  }

  async healthCheck(): Promise<ModuleRuntimeStatus> {
    const degraded = this.renderer?.fallback.isInCooldown() ?? false;
    const streamStatus = this.streamClient?.getStatus() ?? 'DISCONNECTED';
    const health =
      this.disableLiveStream || streamStatus === 'CONNECTED'
        ? degraded
          ? 'DEGRADED'
          : 'HEALTHY'
        : 'DEGRADED';

    return {
      moduleId: this.manifest.id,
      enabled: true,
      lifecycleState: health === 'HEALTHY' ? 'RUNNING' : 'DEGRADED',
      health,
      summary: degraded ? 'Markdown 降级冷却中' : `Stream: ${streamStatus}`,
      metrics: {
        streamStatus,
        cardDegraded: degraded,
        outboxPending: this.ctx?.daos.outbox.countPending() ?? 0,
      },
      lastCheckedAtMs: Date.now(),
    };
  }

  async renderStreamUpdate(
    space: { spaceType: 'dm' | 'group' | 'thread'; spaceId: string; threadId?: string },
    intent: StreamUpdateIntent,
  ): Promise<{ cardId?: string; msgId?: string }> {
    if (!this.renderer) throw new HubError('SYS_INTERNAL_ERROR', 'DingTalk renderer not ready', 500);
    const dtSpace = {
      spaceType: space.spaceType === 'group' ? ('IM_GROUP' as const) : ('IM_ROBOT' as const),
      spaceId: space.spaceId,
    };
    const res = await this.renderer.renderStreamUpdate(dtSpace, intent);
    return {
      ...(res.cardId !== undefined ? { cardId: res.cardId } : {}),
      ...(res.msgId !== undefined ? { msgId: res.msgId } : {}),
    };
  }

  async deliverApproval(
    space: { spaceType: 'dm' | 'group' | 'thread'; spaceId: string; threadId?: string },
    intent: ApprovalIntent,
  ): Promise<{ cardId: string }> {
    if (!this.renderer) throw new HubError('SYS_INTERNAL_ERROR', 'DingTalk renderer not ready', 500);
    const dtSpace = {
      spaceType: space.spaceType === 'group' ? ('IM_GROUP' as const) : ('IM_ROBOT' as const),
      spaceId: space.spaceId,
    };
    const res = await this.renderer.deliverApproval(dtSpace, intent);
    return { cardId: res.cardId };
  }

  async updateApproval(
    space: { spaceId: string; cardId: string },
    request: ApprovalRequest,
  ): Promise<void> {
    if (!this.renderer) return;
    await this.renderer.updateApprovalCard(space.cardId, request);
  }

  async renderDashboard(
    space: { spaceType: 'dm' | 'group' | 'thread'; spaceId: string },
    intent: DashboardIntent,
  ): Promise<{ cardId?: string }> {
    if (!this.renderer) throw new HubError('SYS_INTERNAL_ERROR', 'DingTalk renderer not ready', 500);
    const dtSpace = {
      spaceType: space.spaceType === 'group' ? ('IM_GROUP' as const) : ('IM_ROBOT' as const),
      spaceId: space.spaceId,
    };
    const res = await this.renderer.renderDashboard(dtSpace, intent);
    return res.cardId !== undefined ? { cardId: res.cardId } : {};
  }

  async downloadMedia(
    remoteRef: string,
    destDir: string,
  ): Promise<{ localPath: string; mimeType: string; sizeBytes: number; sha256: string }> {
    if (!this.mediaClient) throw new HubError('SYS_INTERNAL_ERROR', 'Media client not ready', 500);
    return this.mediaClient.downloadByCode(remoteRef, destDir);
  }

  async uploadMedia(_localPath: string, _kind: 'image' | 'file'): Promise<{ remoteRef: string }> {
    return { remoteRef: 'pending_media_upload' };
  }

  onInboundMessage(handler: (msg: InboundMessage) => Promise<void>): void {
    this.messageHandlers.add(handler);
  }

  onInboundAction(handler: (action: ChannelCardAction) => Promise<void>): void {
    this.actionHandlers.add(handler);
  }

  /** 供单测与 Stream 回调调用：强校验 hub.yaml owner_identities['dingtalk'] 白名单 */
  async handleRawCardCallback(ev: DingTalkCardCallbackEvent): Promise<void> {
    const hubCfg = this.ctx?.configBus.getHubConfig();
    const allowedOwners = hubCfg?.owner_identities.dingtalk ?? [];
    if (allowedOwners.length > 0 && !allowedOwners.includes(ev.userId)) {
      this.ctx?.daos.auditLog.append({
        eventType: 'POLICY_DENY',
        actor: `dingtalk:${ev.userId}`,
        actionSummary: `Rejected unauthorized card callback on ${ev.outTrackId}`,
        decision: 'DENY',
      });
      throw new HubError(
        'AUTH_OWNER_MISMATCH',
        `DingTalk user "${ev.userId}" is not in hub.yaml owner_identities.dingtalk`,
        403,
      );
    }

    const parsedContent = JSON.parse(ev.content) as {
      cardPrivateData?: { params?: Record<string, string> };
    };
    const params = parsedContent.cardPrivateData?.params ?? {};
    const parsedAction = ChannelCardActionSchema.safeParse(params);
    if (!parsedAction.success) {
      throw new HubError('CFG_VALIDATION_FAILED', 'Invalid DingTalk card callback payload', 400);
    }

    for (const handler of this.actionHandlers) {
      await handler(parsedAction.data);
    }
  }

  async handleRawRobotMessage(payload: StreamRobotMessagePayload): Promise<void> {
    const text =
      payload.text?.content?.trim() ??
      payload.content?.recognition?.trim() ??
      '';

    const mediaTokens: InboundMessage['mediaTokens'] = [];
    if (payload.content?.downloadCode) {
      const kind =
        payload.msgtype === 'picture'
          ? 'image'
          : payload.msgtype === 'audio'
            ? 'audio'
            : 'file';
      mediaTokens.push({
        kind,
        remoteRef: payload.content.downloadCode,
        ...(payload.content.fileName ? { fileName: payload.content.fileName } : {}),
      });
    }

    const inbound: InboundMessage = {
      channelId: 'dingtalk',
      spaceType: payload.conversationType === '2' ? 'group' : 'dm',
      spaceId: payload.conversationType === '2' ? payload.conversationId : payload.senderStaffId,
      externalMsgId: payload.msgId,
      repliedMsgId: payload.repliedMsg?.msgId ?? null,
      senderId: payload.senderStaffId,
      text,
      mediaTokens,
      receivedAtMs: payload.createAt ?? Date.now(),
    };

    for (const handler of this.messageHandlers) {
      await handler(inbound);
    }
  }

  private async runDiagnostic(): Promise<{
    ok: boolean;
    steps: Array<{ name: string; ok: boolean; detail: string }>;
  }> {
    const steps: Array<{ name: string; ok: boolean; detail: string }> = [];
    const hasSecret = Boolean(this.ctx?.keychain.get('dingtalk.client_secret'));
    steps.push({
      name: 'Keychain dingtalk.client_secret',
      ok: hasSecret,
      detail: hasSecret ? 'Configured' : 'Missing dingtalk.client_secret in Keychain',
    });

    if (hasSecret && this.config.app_key && this.openApi) {
      try {
        await this.openApi.getAccessToken();
        steps.push({ name: 'OpenAPI AccessToken', ok: true, detail: 'Token acquired' });
      } catch (err) {
        steps.push({
          name: 'OpenAPI AccessToken',
          ok: false,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { ok: steps.every((s) => s.ok), steps };
  }
}
