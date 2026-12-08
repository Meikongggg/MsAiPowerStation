import { z } from 'zod';

/** CF Edge Worker 入队与本地消费的原始信封 */
export const EdgeWebhookEnvelopeSchema = z.object({
  envelopeId: z.string().min(1),
  source: z.string().min(1),
  receivedAtMs: z.number().int(),
  headers: z.record(z.string(), z.string()),
  rawBody: z.string(),
  remoteIp: z.string().optional(),
  pathTokenVerified: z.boolean(),
});
export type EdgeWebhookEnvelope = z.infer<typeof EdgeWebhookEnvelopeSchema>;

/** L1 模型输出：统一语义归一化事件 */
export const NormalizedEventSchema = z.object({
  event_id: z.string().min(1),
  source: z.string().min(1),
  category: z.enum(['pr', 'bug', 'task', 'ci', 'alert', 'comment', 'other']),
  action: z.string().min(1),
  entity: z.object({
    type: z.string().min(1),
    id: z.string().min(1),
    title: z.string(),
    url: z.string().url().optional(),
  }),
  actor: z.object({
    name: z.string(),
    is_bot: z.boolean(),
  }),
  relevance_to_user: z.enum(['direct_mention', 'assignee', 'author', 'watcher', 'noise']),
  urgency: z.enum(['P0', 'P1', 'P2', 'P3']),
  summary: z.string().max(400),
  raw_ref: z.string(),
});
export type NormalizedEvent = z.infer<typeof NormalizedEventSchema>;

/** L1 模型输出：结合 routing_rules.md 的动态路由决策 */
export const RoutingDecisionSchema = z.object({
  route_action: z.enum(['ARCHIVE_SILENT', 'NOTIFY_ONLY', 'INVOKE_AGENT', 'REQUIRE_APPROVAL']),
  session_key: z.string().min(1),
  project_id: z.string().nullable().optional(),
  suggested_skill: z.string().nullable().optional(),
  suggested_tier: z.enum(['L1', 'L2', 'L3']).optional(),
  matched_rule: z.string(),
  reason: z.string().optional(),
  task_hint: z.string().optional(),
});
export type RoutingDecision = z.infer<typeof RoutingDecisionSchema>;

/** Webhook 5 阶段处理漏斗落点（对齐 sdd/01 raw_events.pipeline_stage） */
export const WebhookPipelineStageSchema = z.enum([
  'INGESTED',
  'PREFILTERED',
  'DEBOUNCED',
  'L1_ARCHIVED',
  'DISPATCHED',
  'FAILED',
]);
export type WebhookPipelineStage = z.infer<typeof WebhookPipelineStageSchema>;

/** L1 单次 Structured Output 二合一返回体 */
export const L1WebhookEvaluationSchema = z.object({
  normalized_event: NormalizedEventSchema,
  routing_decision: RoutingDecisionSchema,
});
export type L1WebhookEvaluation = z.infer<typeof L1WebhookEvaluationSchema>;
