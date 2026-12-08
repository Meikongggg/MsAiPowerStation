import { z } from 'zod';

export const ApprovalStatusSchema = z.enum([
  'PENDING',
  'APPROVED_EXECUTING',
  'EXECUTED',
  'FAILED',
  'REJECTED',
  'REVISED_REPLANNING',
  'EXPIRED',
  'CANCELLED',
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalChannelCardRefSchema = z.object({
  channelId: z.enum(['dingtalk', 'feishu', 'wecom', 'web']),
  spaceId: z.string(),
  cardId: z.string(),
});
export type ApprovalChannelCardRef = z.infer<typeof ApprovalChannelCardRefSchema>;

export const ApprovalRequestSchema = z.object({
  approvalId: z.string().startsWith('apr_'),
  runId: z.string(),
  sessionId: z.string(),
  stepIndex: z.number().int().nonnegative(),
  toolName: z.string(),
  toolCallId: z.string(),
  argsSha256: z.string().length(64),
  riskLevel: z.enum(['MEDIUM', 'HIGH', 'CRITICAL']),
  policyRuleId: z.string(),
  summaryMarkdown: z.string(),
  channelCards: z.array(ApprovalChannelCardRefSchema).default([]),
  status: ApprovalStatusSchema,
  approverChannelId: z.enum(['dingtalk', 'feishu', 'wecom', 'web']).nullable(),
  decidedBy: z
    .enum(['dingtalk', 'feishu', 'wecom', 'web_console', 'timeout_watchdog', 'kill_switch'])
    .nullable(),
  approverStaffId: z.string().nullable(),
  userInstruction: z.string().nullable(),
  createdAtMs: z.number().int(),
  expiresAtMs: z.number().int(),
  decidedAtMs: z.number().int().nullable(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

/** 多渠道/Web 统一的审批决策输入 */
export const ApprovalDecisionInputSchema = z.object({
  approvalId: z.string().startsWith('apr_'),
  decision: z.enum(['approve', 'revise', 'reject']),
  operatorInstruction: z.string().max(2000).optional(),
  source: z.enum(['dingtalk', 'feishu', 'wecom', 'web_console']),
  operatorId: z.string(),
});
export type ApprovalDecisionInput = z.infer<typeof ApprovalDecisionInputSchema>;

/** 钉钉 Stream 入站互动卡片回调事件 */
export const DingTalkCardCallbackEventSchema = z.object({
  corpId: z.string(),
  outTrackId: z.string(),
  userId: z.string(),
  content: z.string(),
  spaceType: z.enum(['IM_ROBOT', 'IM_GROUP']),
  spaceId: z.string(),
});
export type DingTalkCardCallbackEvent = z.infer<typeof DingTalkCardCallbackEventSchema>;

/** 渠道无关的统一卡片动作联合类型 */
export const ChannelCardActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('stop_task'), run_id: z.string(), session_id: z.string() }),
  z.object({ action: z.literal('focus_session'), session_id: z.string(), task_short_id: z.string() }),
  z.object({ action: z.literal('open_in_ide'), worktree_path: z.string(), session_id: z.string() }),
  z.object({ action: z.literal('toggle_trace'), run_id: z.string(), next_expanded: z.enum(['true', 'false']) }),
  z.object({
    action: z.literal('merge_previous_session'),
    session_id: z.string(),
    previous_session_id: z.string(),
  }),
  z.object({
    action: z.enum(['resume_interrupted_task', 'archive_interrupted_task']),
    run_id: z.string(),
    session_id: z.string(),
  }),
  z.object({
    action: z.enum(['approve', 'revise', 'reject']),
    approval_id: z.string(),
    session_id: z.string(),
    run_id: z.string(),
    operator_instruction: z.string().optional(),
  }),
  z.object({
    action: z.enum(['refresh_dashboard', 'switch_dashboard']),
    view_mode: z.enum(['TASKS', 'COST']),
    period: z.enum(['today', 'week']).optional(),
  }),
  z.object({ action: z.literal('stop_all_tasks') }),
]);
export type ChannelCardAction = z.infer<typeof ChannelCardActionSchema>;

/** Backward-compatible alias */
export const DingTalkCardActionSchema = ChannelCardActionSchema;
export type DingTalkCardAction = ChannelCardAction;
