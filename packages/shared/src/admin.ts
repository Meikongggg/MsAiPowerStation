import { z } from 'zod';
import { ApprovalStatusSchema } from './dingtalk.js';
import { BudgetAlertLevelSchema } from './model.js';

export const AdminSseTopicSchema = z.enum([
  'health',
  'tasks',
  'approvals',
  'quota',
  'config',
  'playwright',
  'audit',
  'system',
]);
export type AdminSseTopic = z.infer<typeof AdminSseTopicSchema>;

export const SystemHealthSnapshotSchema = z.object({
  dingtalk: z.object({
    status: z.enum(['CONNECTED', 'RECONNECTING', 'DISCONNECTED', 'CARD_DEGRADED']),
    rttMs: z.number().int().nonnegative().optional(),
    outboxCount: z.number().int().nonnegative(),
  }),
  cfEdgeBuffer: z.object({
    status: z.enum(['SYNCED', 'BACKLOG', 'UNREACHABLE']),
    depth: z.number().int().nonnegative(),
    lastPullAtMs: z.number().int().optional(),
  }),
  cli: z.object({
    codex: z.object({
      status: z.enum(['READY', 'COOLDOWN', 'UNAUTH', 'NOT_FOUND']),
      cooldownUntilMs: z.number().int().optional(),
      usedInWindow: z.number().int().nonnegative().optional(),
    }),
    gemini: z.object({
      status: z.enum(['READY', 'COOLDOWN', 'UNAUTH', 'NOT_FOUND']),
      cooldownUntilMs: z.number().int().optional(),
      usedToday: z.number().int().nonnegative().optional(),
    }),
  }),
  playwrightTb: z.object({
    status: z.enum(['AUTHENTICATED', 'AUTH_EXPIRED', 'BUSY', 'IDLE']),
    lastCheckedAtMs: z.number().int().optional(),
  }),
  worktrees: z.object({
    active: z.number().int().nonnegative(),
    pendingMerge: z.number().int().nonnegative(),
    prOpened: z.number().int().nonnegative(),
    orphanedDirty: z.number().int().nonnegative(),
  }),
  killSwitchActive: z.boolean(),
  safeModeActive: z.boolean().default(false),
  offlineModeActive: z.boolean().default(false),
});
export type SystemHealthSnapshot = z.infer<typeof SystemHealthSnapshotSchema>;

export const AdminSseEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('health.snapshot'), payload: SystemHealthSnapshotSchema }),
  z.object({
    type: z.literal('task.lifecycle'),
    payload: z.object({
      sessionId: z.string(),
      runId: z.string(),
      shortId: z.string(),
      status: z.string(),
      tier: z.string(),
      channel: z.string(),
      title: z.string(),
    }),
  }),
  z.object({
    type: z.literal('task.trace'),
    payload: z.object({
      sessionId: z.string(),
      runId: z.string(),
      stepIndex: z.number().int(),
      kind: z.enum([
        'thought',
        'text_delta',
        'tool_start',
        'tool_result',
        'handoff',
        'escalation',
        'fallback',
        'artifact_offloaded',
        'final',
      ]),
      summary: z.string(),
      detail: z.record(z.string(), z.unknown()).optional(),
    }),
  }),
  z.object({
    type: z.literal('task.context_metrics'),
    payload: z.object({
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
      stickyChannel: z.string().optional(),
      stickyUntilMs: z.number().int().optional(),
    }),
  }),
  z.object({
    type: z.literal('approval.updated'),
    payload: z.object({
      approvalId: z.string(),
      sessionId: z.string(),
      runId: z.string(),
      status: ApprovalStatusSchema,
      decidedBy: z
        .enum(['web_console', 'dingtalk', 'feishu', 'wecom', 'timeout_watchdog', 'kill_switch'])
        .optional(),
      userInstruction: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('worktree.updated'),
    payload: z.object({
      runId: z.string(),
      status: z.string(),
      worktreePath: z.string(),
      dirty: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('quota.updated'),
    payload: z.object({
      channel: z.string(),
      usedDelta: z.number(),
      costDeltaUsd: z.number(),
      budgetAlertLevel: BudgetAlertLevelSchema,
    }),
  }),
  z.object({
    type: z.literal('playwright.auth_status'),
    payload: z.object({
      state: z.enum(['WAITING_USER_LOGIN', 'AUTHENTICATED', 'TIMEOUT', 'ERROR']),
      message: z.string().optional(),
      remainingSec: z.number().int().optional(),
    }),
  }),
  z.object({
    type: z.literal('config.reloaded'),
    payload: z.object({
      domain: z.string(),
      filePath: z.string(),
      etag: z.string(),
      source: z.enum(['admin_ui', 'external_fs']),
      valid: z.boolean(),
      error: z.string().optional(),
    }),
  }),
  z.object({
    type: z.literal('audit.alert'),
    payload: z.object({
      auditId: z.number().int(),
      eventType: z.string(),
      decision: z.string(),
      toolName: z.string().optional(),
      summary: z.string(),
    }),
  }),
  z.object({
    type: z.literal('system.killswitch'),
    payload: z.object({
      active: z.boolean(),
      triggeredAtMs: z.number().int(),
      killedPids: z.array(z.number().int()),
      cancelledApprovals: z.number().int(),
    }),
  }),
  z.object({
    type: z.literal('system.resync_required'),
    payload: z.object({ reason: z.string() }),
  }),
]);
export type AdminSseEvent = z.infer<typeof AdminSseEventSchema>;

export type AdminSseEnvelope<T extends AdminSseEvent = AdminSseEvent> = T extends AdminSseEvent
  ? {
      id: string;
      tsMs: number;
      topic: AdminSseTopic;
      type: T['type'];
      payload: T['payload'];
    }
  : never;
