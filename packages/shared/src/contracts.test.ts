import { describe, expect, it } from 'vitest';
import {
  AdminSseEventSchema,
  ApprovalDecisionInputSchema,
  ApprovalRequestSchema,
  CanonicalSessionSchema,
  ChannelCapabilitiesSchema,
  ChannelCardActionSchema,
  createApiResponseSchema,
  DiagnosticsBundleManifestSchema,
  ErrorCodeSchema,
  FlightRecorderEntrySchema,
  formatShortId,
  HandoffResultSchema,
  HubConfigSchema,
  HubError,
  ModelsConfigSchema,
  parseShortId,
  PolicyConfigSchema,
  PowerModuleManifestSchema,
  SkillFrontmatterSchema,
  SkillRuntimeMetricsSchema,
  TaskRunStatusSchema,
  TopicGateDecisionSchema,
  WebhookPipelineStageSchema,
} from './index.js';
import { z } from 'zod';

describe('@powerstation/shared contracts (CONTRACT-00~09)', () => {
  it('validates primitives, HubError, ApiResponse, and shortId helpers', () => {
    expect(ErrorCodeSchema.parse('MOD_CIRCULAR_DEPENDENCY')).toBe('MOD_CIRCULAR_DEPENDENCY');
    expect(ErrorCodeSchema.parse('MOD_DUPLICATE_ID')).toBe('MOD_DUPLICATE_ID');
    expect(formatShortId(12)).toBe('#12');
    expect(formatShortId(null)).toBeNull();
    expect(parseShortId('#12')).toBe(12);
    expect(parseShortId('12')).toBeNull();

    const err = new HubError('SEC_POLICY_DENIED_TIER2', 'Denied', 403, false, { rule: 'r1' });
    const schema = createApiResponseSchema(z.object({ ok: z.boolean() }));
    const parsed = schema.parse({ ok: false, error: err.toApiErrorBody(), serverTimeMs: 1700000000000 });
    expect(parsed.ok).toBe(false);
  });

  it('validates TaskRunStatus including INTERRUPTED, CANCELLED, EXPIRED and TopicGateDecision', () => {
    expect(TaskRunStatusSchema.parse('INTERRUPTED')).toBe('INTERRUPTED');
    expect(TaskRunStatusSchema.parse('CANCELLED')).toBe('CANCELLED');
    expect(TaskRunStatusSchema.parse('EXPIRED')).toBe('EXPIRED');
    expect(TaskRunStatusSchema.safeParse('ABORTED').success).toBe(false);

    const gate = TopicGateDecisionSchema.parse({
      action: 'CREATE_NEW',
      bypassedL1ByContinuityBias: false,
      confidence: 0.92,
      previousSessionId: 'task:01J9X',
      reason: 'New unrelated topic',
    });
    expect(gate.previousSessionId).toBe('task:01J9X');
  });

  it('validates ApprovalRequest multi-channel cards and ChannelCardAction', () => {
    const req = ApprovalRequestSchema.parse({
      approvalId: 'apr_01J9X8P4Q',
      runId: 'run_01J9X7K2M',
      sessionId: 'chat:main',
      stepIndex: 2,
      toolName: 'run_shell',
      toolCallId: 'call_1',
      argsSha256: 'a'.repeat(64),
      riskLevel: 'HIGH',
      policyRuleId: 'shell.default',
      summaryMarkdown: 'Write `/tmp/test.txt`',
      channelCards: [{ channelId: 'dingtalk', spaceId: 'IM_ROBOT.u1', cardId: 'appr:apr_01J9X8P4Q' }],
      status: 'PENDING',
      approverChannelId: null,
      decidedBy: null,
      approverStaffId: null,
      userInstruction: null,
      createdAtMs: 1700000000000,
      expiresAtMs: 1700001800000,
      decidedAtMs: null,
    });
    expect(req.channelCards).toHaveLength(1);

    expect(
      ApprovalDecisionInputSchema.safeParse({
        approvalId: 'apr_01J9X8P4Q',
        decision: 'approve',
        source: 'feishu',
        operatorId: 'ou_123',
      }).success,
    ).toBe(true);

    expect(
      ChannelCardActionSchema.safeParse({
        action: 'resume_interrupted_task',
        run_id: 'run_1',
        session_id: 'task:1',
      }).success,
    ).toBe(true);
  });

  it('validates HandoffResult host git diff invariant and SkillFrontmatter scope refine', () => {
    expect(
      HandoffResultSchema.safeParse({
        status: 'success',
        cliSessionRef: {
          engine: 'codex',
          cliSessionId: 'cs_1',
          worktreePath: '/tmp/wt',
          headCommit: 'abc123',
          lastUsedAtMs: 1700000000000,
          estimatedContextRatio: 0.3,
        },
        summary: 'done',
        changedFiles: [{ path: 'src/a.ts', additions: 5, deletions: 2 }],
        sampledByHostGitDiff: false,
        artifactPointers: { transcriptPath: '/tmp/t.log' },
      }).success,
    ).toBe(false);

    expect(
      SkillFrontmatterSchema.safeParse({
        name: 'deploy-check',
        description: 'Valid description for deploy check skill',
        triggers: { keywords: ['deploy'] },
        scope: 'project',
        version: '1.0.0',
        updated_at: '2026-12-07T10:00:00+08:00',
      }).success,
    ).toBe(false);

    expect(
      SkillRuntimeMetricsSchema.parse({
        skillId: 'global/triage-teambition-bug',
        scope: 'global',
        lastUsedAtMs: null,
        status: 'STALE',
      }).status,
    ).toBe('STALE');
  });

  it('validates CONTRACT-09 modularity, observability, and config redlines', () => {
    const caps = ChannelCapabilitiesSchema.parse({
      streamingMode: 'native_card_stream',
      maxCardBytes: 2867,
      supportsInlineInput: true,
      supportsNativeThread: false,
      supportsReaction: false,
    });
    expect(caps.maxCardBytes).toBe(2867);

    expect(
      PowerModuleManifestSchema.parse({
        id: 'channel-dingtalk',
        name: 'DingTalk Channel',
        version: '0.1.0',
        kind: 'channel',
      }).reloadMode,
    ).toBe('hot_swap');

    expect(
      FlightRecorderEntrySchema.parse({
        seq: 0,
        tsMs: 1700000000000,
        trace_id: 'tr_1',
        session_id: 'chat:main',
        run_id: 'run_1',
        module_id: 'agent-runtime',
        kind: 'lifecycle',
        summary: 'started',
      }).seq,
    ).toBe(0);

    expect(
      DiagnosticsBundleManifestSchema.safeParse({
        bundleId: 'diag_1',
        createdAtMs: 1700000000000,
        hubVersion: '0.1.0',
        safeModeActive: false,
        offlineModeActive: false,
        includedRunIds: [],
        redactionApplied: true,
        files: [],
      }).success,
    ).toBe(true);

    expect(WebhookPipelineStageSchema.parse('DEBOUNCED')).toBe('DEBOUNCED');

    // HubConfig defaults
    const hub = HubConfigSchema.parse({});
    expect(hub.runtime.admin_port).toBe(4789);
    expect(hub.owner_identities.dingtalk).toEqual([]);
    expect(hub.channels.default_notify).toBe('dingtalk');

    // PolicyConfig hard security redlines
    const defaultPolicy = PolicyConfigSchema.parse({});
    expect(defaultPolicy.approval.on_timeout).toBe('reject');

    expect(
      PolicyConfigSchema.safeParse({
        approval: { on_timeout: 'approve' },
      }).success,
    ).toBe(false);

    expect(
      PolicyConfigSchema.safeParse({
        paths: { denied_read: [] },
      }).success,
    ).toBe(false);

    expect(
      PolicyConfigSchema.safeParse({
        playwright: { allowed_domains: ['127.0.0.1'] },
      }).success,
    ).toBe(false);

    // ModelsConfig strict: forbids plaintext api_key
    expect(
      ModelsConfigSchema.safeParse({
        api_key: 'sk-leak',
      }).success,
    ).toBe(false);

    // AdminSseEvent & CanonicalSession smoke
    expect(
      AdminSseEventSchema.safeParse({
        type: 'system.resync_required',
        payload: { reason: 'buffer_overflow' },
      }).success,
    ).toBe(true);

    expect(
      CanonicalSessionSchema.safeParse({
        sessionId: 'chat:main',
        shortId: null,
        scope: 'global',
        projectId: null,
        title: 'Main Chat',
        status: 'ACTIVE',
        originChannel: 'dingtalk_dm',
        activeSkillName: null,
        pinnedModelOverride: null,
        stickyChannel: null,
        stickyUntilMs: null,
        worktreePath: null,
        cliSessionRef: null,
        workingState: { goal: 'help user', updatedAtMs: 1700000000000 },
        createdAtMs: 1700000000000,
        updatedAtMs: 1700000000000,
      }).success,
    ).toBe(true);
  });
});
