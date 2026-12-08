import { z } from 'zod';

/** 多模态附件引用：Canonical IR 严禁存 Base64，仅存本地指针与厂商懒上传缓存 */
export const MediaAssetRefSchema = z.object({
  assetId: z.string().min(1),
  kind: z.enum(['image', 'pdf', 'audio', 'file']),
  mimeType: z.string().min(1),
  localPath: z.string().min(1),
  sha256: z.string().length(64),
  sizeBytes: z.number().int().nonnegative(),
  captionL1: z.string().optional(),
  providerRefs: z
    .object({
      openaiFileId: z.string().optional(),
      geminiFileUri: z.string().optional(),
      geminiExpiresAtMs: z.number().int().optional(),
    })
    .default({}),
});
export type MediaAssetRef = z.infer<typeof MediaAssetRefSchema>;

/** 大输出源头卸载占位块（超 2K~3K tokens 或 120 行） */
export const OffloadedOutputSchema = z.object({
  artifactUri: z.string().startsWith('artifact://'),
  localPath: z.string(),
  totalLines: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  previewSummary: z.string(),
});
export type OffloadedOutput = z.infer<typeof OffloadedOutputSchema>;

/** 厂商无关的 Canonical IR Block */
export const CanonicalBlockSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('media_ref'), asset: MediaAssetRefSchema }),
  z.object({
    type: z.literal('reasoning'),
    text: z.string(),
    originProvider: z.enum(['openai', 'gemini', 'ollama']),
    rawSignature: z.string().optional(),
  }),
  z.object({
    type: z.literal('tool_call'),
    callId: z.string().min(1),
    toolName: z.string().min(1),
    argsJson: z.string(),
  }),
  z.object({
    type: z.literal('tool_result'),
    callId: z.string().min(1),
    toolName: z.string().min(1),
    isError: z.boolean().default(false),
    content: z.string(),
    offloaded: OffloadedOutputSchema.optional(),
  }),
]);
export type CanonicalBlock = z.infer<typeof CanonicalBlockSchema>;

export const CanonicalMessageSchema = z.object({
  msgId: z.string().min(1),
  sessionId: z.string().min(1),
  runId: z.string().optional(),
  role: z.enum(['system', 'user', 'assistant', 'tool']),
  blocks: z.array(CanonicalBlockSchema).min(1),
  tainted: z.boolean().default(false),
  createdAtMs: z.number().int(),
  tokenCountEst: z.number().int().nonnegative().optional(),
});
export type CanonicalMessage = z.infer<typeof CanonicalMessageSchema>;

/** 常驻 L3 的结构化防失忆活体状态表（硬上限 ~1,500 tokens） */
export const WorkingStateSchema = z.object({
  goal: z.string(),
  userConstraints: z.array(z.string()).default([]),
  completedActions: z.array(z.string()).default([]),
  modifiedFiles: z.array(z.string()).default([]),
  ruledOutHypotheses: z.array(z.string()).default([]),
  openBlockersAndNext: z.array(z.string()).default([]),
  artifactIndex: z
    .array(
      z.object({
        uri: z.string(),
        description: z.string(),
      }),
    )
    .default([]),
  updatedAtMs: z.number().int(),
});
export type WorkingState = z.infer<typeof WorkingStateSchema>;

/** CLI 交接会话引用 */
export const CliSessionRefSchema = z.object({
  engine: z.enum(['codex', 'gemini']),
  cliSessionId: z.string(),
  worktreePath: z.string(),
  headCommit: z.string(),
  lastUsedAtMs: z.number().int(),
  estimatedContextRatio: z.number().min(0).max(1),
  consecutiveFailures: z.number().int().nonnegative().default(0),
});
export type CliSessionRef = z.infer<typeof CliSessionRefSchema>;

/** 三层作用域会话实体状态 */
export const SessionStatusSchema = z.enum(['ACTIVE', 'PAUSED', 'WAITING_APPROVAL', 'ARCHIVED']);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

/** 单次执行实例状态（与 sdd/01 task_runs.status 完全对齐） */
export const TaskRunStatusSchema = z.enum([
  'QUEUED',
  'RUNNING',
  'WAITING_APPROVAL',
  'INTERRUPTED',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'EXPIRED',
]);
export type TaskRunStatus = z.infer<typeof TaskRunStatusSchema>;

export const CanonicalSessionSchema = z.object({
  sessionId: z.string().min(1),
  shortId: z.string().regex(/^#\d+$/).nullable(),
  scope: z.enum(['global', 'project', 'task']),
  projectId: z.string().nullable(),
  title: z.string(),
  status: SessionStatusSchema,
  originChannel: z.enum(['dingtalk_dm', 'dingtalk_group', 'webhook', 'cron', 'web_console']),
  activeSkillName: z.string().nullable(),
  pinnedModelOverride: z.string().nullable(),
  stickyChannel: z.string().nullable(),
  stickyUntilMs: z.number().int().nullable(),
  worktreePath: z.string().nullable(),
  cliSessionRef: CliSessionRefSchema.nullable(),
  workingState: WorkingStateSchema,
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type CanonicalSession = z.infer<typeof CanonicalSessionSchema>;

/** Topic Gate 切题分诊决策 */
export const TopicGateDecisionSchema = z.object({
  action: z.enum(['CONTINUE_CURRENT', 'SWITCH_TO_PAUSED', 'CREATE_NEW']),
  bypassedL1ByContinuityBias: z.boolean(),
  confidence: z.number().min(0).max(1),
  targetSessionId: z.string().optional(),
  previousSessionId: z.string().optional(),
  reason: z.string(),
});
export type TopicGateDecision = z.infer<typeof TopicGateDecisionSchema>;
