import { z } from 'zod';
import type { AgentEvent } from './agent.js';
import { ApprovalRequestSchema } from './dingtalk.js';
import type { ApprovalRequest, ChannelCardAction } from './dingtalk.js';
import type { CanonicalChunk, ModelChannel, ModelGatewayRequest, ToolDefinitionSpec } from './model.js';
import type { EdgeWebhookEnvelope, NormalizedEvent } from './webhook.js';

export const ModuleKindSchema = z.enum([
  'channel',
  'event_source',
  'model_provider',
  'tool_bundle',
  'runtime_service',
  'console_extension',
]);
export type ModuleKind = z.infer<typeof ModuleKindSchema>;

export const ConfigReloadModeSchema = z.enum([
  'hot_swap',
  'module_restart',
  'process_restart',
]);
export type ConfigReloadMode = z.infer<typeof ConfigReloadModeSchema>;

/** 后台自动表单渲染元数据（CFG-002） */
export const ConfigWidgetTypeSchema = z.enum([
  'toggle',
  'text',
  'number',
  'slider',
  'select',
  'multi-select',
  'secret-keychain',
  'dir-picker',
  'cron-expr',
  'code-yaml',
  'code-markdown',
]);
export type ConfigWidgetType = z.infer<typeof ConfigWidgetTypeSchema>;

export const ConfigFieldUiMetaSchema = z.object({
  path: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  widget: ConfigWidgetTypeSchema,
  group: z.string().default('general'),
  order: z.number().int().default(100),
  reloadMode: ConfigReloadModeSchema.default('hot_swap'),
  keychainAccount: z.string().optional(),
  unit: z.string().optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  step: z.number().optional(),
  options: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
  monotonicTighten: z
    .enum(['none', 'max_only', 'min_only', 'tier_up_only', 'union_append'])
    .default('none'),
});
export type ConfigFieldUiMeta = z.infer<typeof ConfigFieldUiMetaSchema>;

/** 模块静态清单（MOD-002） */
export const PowerModuleManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
  name: z.string().min(1),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  kind: ModuleKindSchema,
  dependencies: z.array(z.string()).default([]),
  configDomain: z.string().optional(),
  reloadMode: ConfigReloadModeSchema.default('hot_swap'),
  uiMeta: z.array(ConfigFieldUiMetaSchema).default([]),
});
export type PowerModuleManifest = z.infer<typeof PowerModuleManifestSchema>;

/** 模块实时运行态与健康快照 */
export const ModuleLifecycleStateSchema = z.enum([
  'REGISTERED',
  'INITIALIZING',
  'READY',
  'RUNNING',
  'RELOADING',
  'DEGRADED',
  'CIRCUIT_OPEN',
  'FAILED',
  'SAFE_MODE',
  'STOPPING',
  'STOPPED',
]);
export type ModuleLifecycleState = z.infer<typeof ModuleLifecycleStateSchema>;

export const ModuleRuntimeStatusSchema = z.object({
  moduleId: z.string(),
  enabled: z.boolean(),
  lifecycleState: ModuleLifecycleStateSchema,
  health: z.enum(['HEALTHY', 'DEGRADED', 'UNHEALTHY', 'DISABLED']),
  summary: z.string().optional(),
  metrics: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  lastCheckedAtMs: z.number().int(),
  lastError: z.string().optional(),
});
export type ModuleRuntimeStatus = z.infer<typeof ModuleRuntimeStatusSchema>;

/** 扩展点 1：多渠道交互通道适配器（钉钉/飞书/企微/WebChat） */
export const ChannelCapabilitiesSchema = z.object({
  streamingMode: z.enum(['native_card_stream', 'patch_edit', 'final_only']),
  maxCardBytes: z.number().int().positive(),
  supportsInlineInput: z.boolean(),
  supportsNativeThread: z.boolean(),
  supportsReaction: z.boolean(),
});
export type ChannelCapabilities = z.infer<typeof ChannelCapabilitiesSchema>;

export const InboundMessageSchema = z.object({
  channelId: z.enum(['dingtalk', 'feishu', 'wecom', 'web']),
  spaceType: z.enum(['dm', 'group', 'thread']),
  spaceId: z.string().min(1),
  externalMsgId: z.string().min(1),
  threadId: z.string().nullable().optional(),
  repliedMsgId: z.string().nullable().optional(),
  senderId: z.string().min(1),
  text: z.string(),
  mediaTokens: z
    .array(
      z.object({
        kind: z.enum(['image', 'pdf', 'audio', 'file']),
        remoteRef: z.string(),
        fileName: z.string().optional(),
        mimeType: z.string().optional(),
      }),
    )
    .default([]),
  receivedAtMs: z.number().int(),
});
export type InboundMessage = z.infer<typeof InboundMessageSchema>;

/** 渠道无关的出站语义原语 */
export const StreamUpdateIntentSchema = z.object({
  sessionId: z.string(),
  runId: z.string(),
  shortId: z.string().nullable(),
  title: z.string(),
  statusLabel: z.string(),
  phase: z.enum(['running', 'waiting_approval', 'completed', 'interrupted', 'failed', 'cancelled']),
  contentMarkdown: z.string(),
  traceSummary: z.string().optional(),
  traceLines: z.array(z.string()).default([]),
  metaFooter: z.string().optional(),
  isFinal: z.boolean().default(false),
  worktreePath: z.string().optional(),
});
export type StreamUpdateIntent = z.infer<typeof StreamUpdateIntentSchema>;

export const ApprovalIntentSchema = z.object({
  request: ApprovalRequestSchema,
  shortId: z.string().nullable(),
  targetSpaces: z.array(
    z.object({
      channelId: z.enum(['dingtalk', 'feishu', 'wecom', 'web']),
      spaceType: z.enum(['dm', 'group', 'thread']),
      spaceId: z.string(),
    }),
  ),
});
export type ApprovalIntent = z.infer<typeof ApprovalIntentSchema>;

export const DashboardIntentSchema = z.object({
  viewMode: z.enum(['TASKS', 'COST']),
  period: z.enum(['today', 'week']).optional(),
  payload: z.record(z.string(), z.unknown()),
});
export type DashboardIntent = z.infer<typeof DashboardIntentSchema>;

export interface ChannelCallbackRoute {
  method: 'GET' | 'POST';
  path: string;
  handler: (req: {
    headers: Record<string, string>;
    query: Record<string, string>;
    rawBody: string;
  }) => Promise<{ status: number; body: string; contentType?: string }>;
}

export interface ChannelAdapter {
  readonly channelId: 'dingtalk' | 'feishu' | 'wecom' | 'web';
  readonly inboundMode: 'websocket' | 'http_callback';
  readonly capabilities: ChannelCapabilities;
  startStream(): Promise<void>;
  stopStream(): Promise<void>;
  getCallbackRoutes?(): ChannelCallbackRoute[];
  renderStreamUpdate(
    space: { spaceType: 'dm' | 'group' | 'thread'; spaceId: string; threadId?: string },
    intent: StreamUpdateIntent,
  ): Promise<{ cardId?: string; msgId?: string }>;
  deliverApproval(
    space: { spaceType: 'dm' | 'group' | 'thread'; spaceId: string; threadId?: string },
    intent: ApprovalIntent,
  ): Promise<{ cardId: string }>;
  updateApproval(space: { spaceId: string; cardId: string }, request: ApprovalRequest): Promise<void>;
  renderDashboard(
    space: { spaceType: 'dm' | 'group' | 'thread'; spaceId: string },
    intent: DashboardIntent,
  ): Promise<{ cardId?: string }>;
  setReaction?(space: { spaceId: string; externalMsgId: string }, emoji: string): Promise<void>;
  downloadMedia(
    remoteRef: string,
    destDir: string,
  ): Promise<{ localPath: string; mimeType: string; sizeBytes: number; sha256: string }>;
  uploadMedia(localPath: string, kind: 'image' | 'file'): Promise<{ remoteRef: string }>;
  onInboundMessage(handler: (msg: InboundMessage) => Promise<void>): void;
  onInboundAction(handler: (action: ChannelCardAction) => Promise<void>): void;
  sendAgentEvent?(sessionId: string, event: AgentEvent): Promise<void>;
}

/** 扩展点 2：外部事件源适配器 */
export interface EventSourceAdapter {
  readonly sourceId: string;
  verifySignature(envelope: EdgeWebhookEnvelope): Promise<boolean>;
  prefilterAndEnrich(
    envelope: EdgeWebhookEnvelope,
  ): Promise<{ drop: boolean; dropReason?: string; enrichedPayload?: unknown }>;
  writeBack?(event: NormalizedEvent, action: string, payload: Record<string, unknown>): Promise<unknown>;
}

/** 扩展点 3：大模型通道适配器 */
export interface ModelProviderAdapter {
  readonly channel: ModelChannel;
  readonly supportsPromptCache: boolean;
  stream(request: ModelGatewayRequest): AsyncIterable<CanonicalChunk>;
  probeHealth(): Promise<ModuleRuntimeStatus>;
}

/** 扩展点 4：工具包扩展点 */
export interface ToolBundle {
  readonly bundleId: string;
  readonly lazyStart: boolean;
  readonly idleTimeoutMs?: number;
  listTools(): Promise<Array<ToolDefinitionSpec & { defaultRiskTier: 0 | 1 | 2 }>>;
  executeTool(
    toolName: string,
    args: Record<string, unknown>,
    ctx: { sessionId: string; runId: string; worktreePath?: string },
  ): Promise<{ content: string; isError?: boolean }>;
  disposeIdle?(): Promise<void>;
}

/** 扩展点 5：后台指挥中心自发现扩展 */
export interface ConsoleExtension {
  readonly moduleId: string;
  readonly sectionTitle: string;
  readonly healthWidgetKey?: string;
  getUiMeta(): ConfigFieldUiMeta[];
  runDiagnostic?(): Promise<{
    ok: boolean;
    steps: Array<{ name: string; ok: boolean; detail: string }>;
  }>;
}

/** PowerModule 通用生命周期协议（MOD-002） */
export interface PowerModule<TContext = unknown, TConfig = Record<string, unknown>> {
  readonly manifest: PowerModuleManifest;
  readonly configSchema?: z.ZodType<TConfig, z.ZodTypeDef, unknown>;
  init(ctx: TContext): Promise<void>;
  start(): Promise<void>;
  healthCheck(): Promise<ModuleRuntimeStatus>;
  reloadConfig?(next: TConfig, diff: Record<string, unknown>): Promise<{ requiresRestart?: boolean } | void>;
  stop(reason: string): Promise<void>;
}
