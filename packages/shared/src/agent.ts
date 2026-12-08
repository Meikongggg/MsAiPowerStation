import { z } from 'zod';
import { CliSessionRefSchema, OffloadedOutputSchema } from './context.js';
import { ModelChannelSchema, ModelTierSchema, TokenUsageSchema } from './model.js';

/** 主脑 -> Codex/Gemini CLI 去程最小完备交接包 */
export const HandoffPackSchema = z.object({
  runId: z.string(),
  sessionId: z.string(),
  engine: z.enum(['codex', 'gemini']),
  worktreePath: z.string(),
  objective: z.string(),
  acceptanceCriteria: z.array(z.string()),
  scopeConstraints: z.array(z.string()),
  pinnedEvidence: z.array(z.string()),
  ruledOutHypotheses: z.array(z.string()),
  recentTurnSummaries: z.array(z.string()).max(5),
  attachmentLocalPaths: z.array(z.string()).default([]),
  resumeCliSessionId: z.string().optional(),
});
export type HandoffPack = z.infer<typeof HandoffPackSchema>;

/** CLI -> 主脑 回程结构化归档结果（宿主机直接 git diff 采样） */
export const HandoffResultSchema = z.object({
  status: z.enum(['success', 'partial', 'failed', 'rate_limited', 'timeout_killed']),
  cliSessionRef: CliSessionRefSchema,
  summary: z.string(),
  changedFiles: z.array(
    z.object({
      path: z.string(),
      additions: z.number().int().nonnegative(),
      deletions: z.number().int().nonnegative(),
    }),
  ),
  sampledByHostGitDiff: z.literal(true),
  verification: z
    .object({
      command: z.string(),
      exitCode: z.number().int(),
      failureTail: z.string().optional(),
    })
    .optional(),
  artifactPointers: z.object({
    transcriptPath: z.string(),
    patchPath: z.string().optional(),
  }),
});
export type HandoffResult = z.infer<typeof HandoffResultSchema>;

/** Agent 内核向渠道网关 & Web 后台统一广播的事件流 */
export const AgentEventSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('thought'),
    sessionId: z.string(),
    runId: z.string(),
    stepIndex: z.number().int(),
    summary: z.string(),
    tsMs: z.number().int(),
  }),
  z.object({
    kind: z.literal('text_delta'),
    sessionId: z.string(),
    runId: z.string(),
    delta: z.string(),
    tsMs: z.number().int(),
  }),
  z.object({
    kind: z.literal('tool_start'),
    sessionId: z.string(),
    runId: z.string(),
    stepIndex: z.number().int(),
    callId: z.string(),
    toolName: z.string(),
    argsPreview: z.string(),
    tsMs: z.number().int(),
  }),
  z.object({
    kind: z.literal('tool_result'),
    sessionId: z.string(),
    runId: z.string(),
    stepIndex: z.number().int(),
    callId: z.string(),
    toolName: z.string(),
    isError: z.boolean(),
    durationMs: z.number().int(),
    summary: z.string(),
    offloaded: OffloadedOutputSchema.optional(),
    tsMs: z.number().int(),
  }),
  z.object({
    kind: z.literal('handoff'),
    sessionId: z.string(),
    runId: z.string(),
    stepIndex: z.number().int(),
    engine: z.enum(['codex', 'gemini']),
    mode: z.enum(['resume', 'fresh']),
    summary: z.string(),
    tsMs: z.number().int(),
  }),
  z.object({
    kind: z.literal('escalation'),
    sessionId: z.string(),
    runId: z.string(),
    fromTier: ModelTierSchema,
    toTier: ModelTierSchema,
    reason: z.string(),
    tsMs: z.number().int(),
  }),
  z.object({
    kind: z.literal('fallback'),
    sessionId: z.string(),
    runId: z.string(),
    fromChannel: ModelChannelSchema,
    toChannel: ModelChannelSchema,
    reason: z.string(),
    tsMs: z.number().int(),
  }),
  z.object({
    kind: z.literal('artifact_offloaded'),
    sessionId: z.string(),
    runId: z.string(),
    stepIndex: z.number().int(),
    offloaded: OffloadedOutputSchema,
    tsMs: z.number().int(),
  }),
  z.object({
    kind: z.literal('approval_required'),
    sessionId: z.string(),
    runId: z.string(),
    approvalId: z.string(),
    riskLevel: z.enum(['MEDIUM', 'HIGH', 'CRITICAL']),
    summaryMarkdown: z.string(),
    tsMs: z.number().int(),
  }),
  z.object({
    kind: z.literal('context_metrics'),
    sessionId: z.string(),
    runId: z.string(),
    layers: z.object({
      l0: z.number().int(),
      l1: z.number().int(),
      l2: z.number().int(),
      l3: z.number().int(),
      l4: z.number().int(),
      l5: z.number().int(),
    }),
    totalTokens: z.number().int(),
    windowMax: z.number().int(),
    highWatermark: z.number().int(),
    cacheHitRatio: z.number().min(0).max(1),
    tsMs: z.number().int(),
  }),
  z.object({
    kind: z.literal('final'),
    sessionId: z.string(),
    runId: z.string(),
    finalMarkdown: z.string(),
    usage: TokenUsageSchema,
    durationMs: z.number().int(),
    worktreePath: z.string().optional(),
    tsMs: z.number().int(),
  }),
  z.object({
    kind: z.literal('error'),
    sessionId: z.string(),
    runId: z.string(),
    code: z.string(),
    message: z.string(),
    tsMs: z.number().int(),
  }),
]);
export type AgentEvent = z.infer<typeof AgentEventSchema>;
export type AgentEventStream = AsyncIterable<AgentEvent>;
