import { z } from 'zod';
import type { CanonicalMessage } from './context.js';

export const ModelTierSchema = z.enum(['L0', 'L1', 'L2', 'L3']);
export type ModelTier = z.infer<typeof ModelTierSchema>;

export const ModelChannelSchema = z.enum([
  'codex_cli',
  'gemini_cli',
  'openai_api',
  'gemini_api',
  'ollama_local',
]);
export type ModelChannel = z.infer<typeof ModelChannelSchema>;

export const ReasoningEffortSchema = z.enum(['off', 'low', 'medium', 'high']);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const BudgetAlertLevelSchema = z.enum(['NORMAL', 'WARN_80', 'LIMIT_100']);
export type BudgetAlertLevel = z.infer<typeof BudgetAlertLevelSchema>;

export const RoutingHintSchema = z.object({
  sessionId: z.string(),
  runId: z.string(),
  preferredTier: ModelTierSchema.optional(),
  overrideAlias: z.string().optional(),
  reasoningEffort: ReasoningEffortSchema.default('medium'),
  preferSubscriptionCli: z.boolean().default(false),
  stickyChannel: ModelChannelSchema.optional(),
  structuredOutputSchemaName: z.string().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
});
export type RoutingHint = z.infer<typeof RoutingHintSchema>;

export interface ToolDefinitionSpec {
  name: string;
  description: string;
  inputJsonSchema: Record<string, unknown>;
}

export interface ModelGatewayRequest {
  systemBlocks: {
    l0SystemPrompt: string;
    l2FrozenProfileAndSkillsIndex: string;
    l3TaskAnchorAndWorkingState: string;
  };
  tools: ToolDefinitionSpec[];
  messages: CanonicalMessage[];
  volatileTailText?: string;
  routingHint: RoutingHint;
  abortSignal?: AbortSignal;
}

export const TokenUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative().default(0),
  estimatedCostUsd: z.number().nonnegative(),
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export type CanonicalChunk =
  | { type: 'meta'; channel: ModelChannel; modelId: string; tier: ModelTier; cacheHitRatio?: number }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call_complete'; callId: string; toolName: string; argsJson: string }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'done'; finishReason: 'stop' | 'tool_calls' | 'length' | 'aborted' }
  | { type: 'error'; code: string; message: string; retryable: boolean };

export interface ModelGateway {
  stream(request: ModelGatewayRequest): AsyncIterable<CanonicalChunk>;
  getQuotaSnapshot(): Promise<QuotaSnapshot>;
}

export const QuotaSnapshotSchema = z.object({
  capturedAtMs: z.number().int(),
  cli: z.object({
    codex: z.object({
      status: z.enum(['READY', 'COOLDOWN', 'UNAUTH', 'NOT_FOUND']),
      usedIn5hWindow: z.number().int().nonnegative(),
      usedInWeek: z.number().int().nonnegative(),
      cooldownUntilMs: z.number().int().nullable(),
      lastStatusSummary: z.string().optional(),
      windows: z.object({
        fiveHour: z.object({ usedPct: z.number(), remainingPct: z.number(), resetAtMs: z.number().nullable(), observedAtMs: z.number() }).nullable(),
        weekly: z.object({ usedPct: z.number(), remainingPct: z.number(), resetAtMs: z.number().nullable(), observedAtMs: z.number() }).nullable(),
      }).optional(),
    }),
    gemini: z.object({
      status: z.enum(['READY', 'COOLDOWN', 'UNAUTH', 'NOT_FOUND']),
      usedToday: z.number().int().nonnegative(),
      cooldownUntilMs: z.number().int().nullable(),
      lastStatusSummary: z.string().optional(),
      windows: z.object({
        fiveHour: z.object({ usedPct: z.number(), remainingPct: z.number(), resetAtMs: z.number().nullable(), observedAtMs: z.number() }).nullable(),
        weekly: z.object({ usedPct: z.number(), remainingPct: z.number(), resetAtMs: z.number().nullable(), observedAtMs: z.number() }).nullable(),
      }).optional(),
    }),
  }),
  api: z.object({
    todayCostUsd: z.number().nonnegative(),
    dailySoftLimitUsd: z.number().positive(),
    dailyHardLimitUsd: z.number().positive(),
    cacheSavedTodayUsd: z.number().nonnegative(),
    budgetAlertLevel: BudgetAlertLevelSchema,
    byChannel: z.record(
      z.string(),
      z.object({
        requests: z.number().int().nonnegative(),
        costUsd: z.number().nonnegative(),
        remainingRateLimit: z.number().int().optional(),
      }),
    ),
  }),
});
export type QuotaSnapshot = z.infer<typeof QuotaSnapshotSchema>;
