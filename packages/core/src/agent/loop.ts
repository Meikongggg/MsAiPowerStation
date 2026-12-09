import fs from 'node:fs';
import { SkillManager } from '../skills/skill-manager.js';
import {
  formatShortId,
  HubError,
  type AgentEvent,
  type CanonicalBlock,
  type CanonicalMessage,
  type ModelGateway,
  type ModelTier,
  type TokenUsage,
  type ToolBundle,
  type ToolDefinitionSpec,
} from '@powerstation/shared';
import type { KernelContext } from '../kernel/power-kernel.js';
import type { ApprovalService } from '../security/approval-service.js';
import type { AuditLogService } from '../security/audit-log.js';
import type { PolicyEvaluation, PolicyGuard } from '../security/policy-guard.js';
import type { SecretRedactor } from '../security/redactor.js';

export interface AgentLoopDeps {
  ctx: KernelContext;
  modelGateway: ModelGateway;
  policyGuard: PolicyGuard;
  approvalService: ApprovalService;
  auditLog: AuditLogService;
  redactor: SecretRedactor;
}

export interface AgentRunInput {
  sessionId: string;
  runId: string;
  userText: string;
  preferredTier?: ModelTier;
  overrideAlias?: string;
  tainted?: boolean;
  worktreePath?: string;
  maxSteps?: number;
  abortSignal?: AbortSignal;
}

export interface AgentRunOutput {
  runId: string;
  sessionId: string;
  finalMarkdown: string;
  status: 'COMPLETED' | 'CANCELLED' | 'FAILED';
  usage: TokenUsage;
  durationMs: number;
}

const DEFAULT_L0_SYSTEM_PROMPT = [
  '你是 MsAiPowerStation 本地 Mac 个人智能体中枢的主脑助手。',
  '请使用简洁、准确、工程化的中文回答问题；需要查看文件或执行命令时调用已注册工具。',
  '严禁尝试读取敏感凭据或绕过安全策略。',
].join('\n');

/**
 * FR-AR-01 / T1.10 MVP 轻量 Agent Loop：
 * Plan -> Tool Call -> PolicyGuard Hook -> (Tier 1 Approval Suspend/Resume) -> Execute -> Observe
 */
export class AgentLoop {
  private readonly deps: AgentLoopDeps;

  constructor(deps: AgentLoopDeps) {
    this.deps = deps;
  }

  async run(input: AgentRunInput): Promise<AgentRunOutput> {
    const startMs = Date.now();
    const { ctx } = this.deps;
    const maxSteps = input.maxSteps ?? 10;

    if (ctx.daos.systemKv.getJson<boolean>('system_halted') === true) {
      throw new HubError('SYS_KILL_SWITCH_ACTIVE', 'Global Kill Switch is active.', 503);
    }

    const session = ctx.daos.sessions.getById(input.sessionId);
    const shortId = formatShortId(session?.short_id ?? null);

    // Append user message to SQLite Canonical IR
    ctx.daos.sessions.appendMessage({
      sessionId: input.sessionId,
      runId: input.runId,
      role: 'user',
      blocks: [{ type: 'text', text: input.userText }],
    });

    // Freeze L2 USER.md snapshot for this run (Prompt Cache stable)
    const l2UserMd = fs.existsSync(ctx.paths.userMd)
      ? fs.readFileSync(ctx.paths.userMd, 'utf8')
      : '';
    const activeSkills = new SkillManager(ctx.paths.skillsDir, ctx.db).getActiveL2Index();
    const l2SkillIndex = activeSkills.length > 0
      ? `\n<available_skills>\n${activeSkills.map((skill) => `- ${skill.name}: ${skill.description}`).join('\n')}\n</available_skills>`
      : '';

    // Collect all tools from registered ToolBundles sorted alphabetically (L1 Cache invariant)
    const toolMap = new Map<string, { bundle: ToolBundle; defaultRiskTier: 0 | 1 | 2 }>();
    const toolSpecs: ToolDefinitionSpec[] = [];
    for (const bundle of ctx.registry.listToolBundles()) {
      const specs = await bundle.listTools();
      for (const spec of specs) {
        toolMap.set(spec.name, { bundle, defaultRiskTier: spec.defaultRiskTier });
        toolSpecs.push({
          name: spec.name,
          description: spec.description,
          inputJsonSchema: spec.inputJsonSchema,
        });
      }
    }
    toolSpecs.sort((a, b) => a.name.localeCompare(b.name));

    const totalUsage: TokenUsage = {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      estimatedCostUsd: 0,
    };

    let finalMarkdown = '';

    try {
      for (let step = 0; step < maxSteps; step++) {
        if (input.abortSignal?.aborted) {
          ctx.daos.sessions.updateTaskRunStatus(input.runId, 'CANCELLED');
          return {
            runId: input.runId,
            sessionId: input.sessionId,
            finalMarkdown: finalMarkdown || '🛑 任务已中止。',
            status: 'CANCELLED',
            usage: totalUsage,
            durationMs: Date.now() - startMs,
          };
        }

        const historyRows = ctx.daos.sessions.listActiveMessages(input.sessionId);
        const messages: CanonicalMessage[] = historyRows.map((row) => ({
          msgId: `msg_${row.id}`,
          sessionId: row.session_id,
          ...(row.run_id ? { runId: row.run_id } : {}),
          role: row.role,
          blocks: JSON.parse(row.blocks_json) as CanonicalBlock[],
          tainted: Boolean(input.tainted),
          createdAtMs: row.created_at_ms,
        }));

        let stepText = '';
        const pendingToolCalls: Array<{ callId: string; toolName: string; argsJson: string }> = [];

        const streamReq = {
          systemBlocks: {
            l0SystemPrompt: DEFAULT_L0_SYSTEM_PROMPT,
            l2FrozenProfileAndSkillsIndex: l2UserMd + l2SkillIndex,
            l3TaskAnchorAndWorkingState: '',
          },
          tools: toolSpecs,
          messages,
          routingHint: {
            sessionId: input.sessionId,
            runId: input.runId,
            ...(input.preferredTier ? { preferredTier: input.preferredTier } : {}),
            ...(input.overrideAlias ? { overrideAlias: input.overrideAlias } : {}),
            reasoningEffort: 'medium' as const,
            preferSubscriptionCli: false,
          },
          ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
        };

        for await (const chunk of this.deps.modelGateway.stream(streamReq)) {
          if (input.abortSignal?.aborted) break;

          if (chunk.type === 'text_delta') {
            stepText += chunk.text;
            await this.emit({
              kind: 'text_delta',
              sessionId: input.sessionId,
              runId: input.runId,
              delta: chunk.text,
              tsMs: Date.now(),
            });
          } else if (chunk.type === 'tool_call_complete') {
            pendingToolCalls.push({
              callId: chunk.callId,
              toolName: chunk.toolName,
              argsJson: chunk.argsJson,
            });
          } else if (chunk.type === 'usage') {
            totalUsage.inputTokens += chunk.usage.inputTokens;
            totalUsage.cachedInputTokens += chunk.usage.cachedInputTokens;
            totalUsage.outputTokens += chunk.usage.outputTokens;
            totalUsage.reasoningTokens += chunk.usage.reasoningTokens;
            totalUsage.estimatedCostUsd += chunk.usage.estimatedCostUsd;
          } else if (chunk.type === 'error') {
            throw new HubError('SYS_INTERNAL_ERROR', chunk.message, 502, chunk.retryable);
          }
        }

        if (input.abortSignal?.aborted) {
          ctx.daos.sessions.updateTaskRunStatus(input.runId, 'CANCELLED');
          return {
            runId: input.runId,
            sessionId: input.sessionId,
            finalMarkdown: stepText || '🛑 任务已中止。',
            status: 'CANCELLED',
            usage: totalUsage,
            durationMs: Date.now() - startMs,
          };
        }

        // Persist assistant turn
        const assistantBlocks: CanonicalBlock[] = [];
        if (stepText) assistantBlocks.push({ type: 'text', text: stepText });
        for (const tc of pendingToolCalls) {
          assistantBlocks.push({
            type: 'tool_call',
            callId: tc.callId,
            toolName: tc.toolName,
            argsJson: tc.argsJson,
          });
        }
        if (assistantBlocks.length > 0) {
          ctx.daos.sessions.appendMessage({
            sessionId: input.sessionId,
            runId: input.runId,
            role: 'assistant',
            blocks: assistantBlocks,
          });
        }

        // If no tool calls, we are done!
        if (pendingToolCalls.length === 0) {
          finalMarkdown = this.deps.redactor.redactText(stepText).redacted;
          ctx.daos.sessions.updateTaskRunStatus(input.runId, 'COMPLETED');
          await this.emit({
            kind: 'final',
            sessionId: input.sessionId,
            runId: input.runId,
            finalMarkdown,
            usage: totalUsage,
            durationMs: Date.now() - startMs,
            ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
            tsMs: Date.now(),
          });
          return {
            runId: input.runId,
            sessionId: input.sessionId,
            finalMarkdown,
            status: 'COMPLETED',
            usage: totalUsage,
            durationMs: Date.now() - startMs,
          };
        }

        // Execute each tool call through Kernel PolicyGuard Hook
        for (const tc of pendingToolCalls) {
          if (input.abortSignal?.aborted) break;
          const toolEntry = toolMap.get(tc.toolName);
          let parsedArgs: Record<string, unknown> = {};
          try {
            parsedArgs = JSON.parse(tc.argsJson || '{}') as Record<string, unknown>;
          } catch {
            parsedArgs = {};
          }

          await this.emit({
            kind: 'tool_start',
            sessionId: input.sessionId,
            runId: input.runId,
            stepIndex: step,
            callId: tc.callId,
            toolName: tc.toolName,
            argsPreview: this.deps.redactor.redactText(tc.argsJson).redacted.slice(0, 200),
            tsMs: Date.now(),
          });

          const toolStartMs = Date.now();
          let resultContent = '';
          let isError = false;

          if (!toolEntry) {
            resultContent = `Error: tool "${tc.toolName}" is not registered.`;
            isError = true;
          } else {
            const evalRes = this.evaluateToolCall(tc.toolName, parsedArgs, toolEntry.defaultRiskTier, input);

            if (evalRes.tier === 'TIER_2_DENY') {
              this.deps.auditLog.record({
                eventType: 'POLICY_DENY',
                runId: input.runId,
                sessionId: input.sessionId,
                actor: 'agent_loop',
                toolName: tc.toolName,
                actionSummary: `Tier 2 blocked ${tc.toolName}: ${evalRes.reason}`,
                argsRedactedJson: tc.argsJson,
                policyTier: 2,
                policyRuleId: evalRes.ruleId,
                decision: 'DENY',
              });
              resultContent = `PolicyGuard Tier 2 Denied (${evalRes.ruleId}): ${evalRes.reason}`;
              isError = true;
            } else if (evalRes.tier === 'TIER_1_APPROVAL') {
              ctx.daos.sessions.updateTaskRunStatus(input.runId, 'WAITING_APPROVAL');
              const { request, waitForDecision } = await this.deps.approvalService.createAndDispatch({
                runId: input.runId,
                sessionId: input.sessionId,
                shortId,
                stepIndex: step,
                toolName: tc.toolName,
                toolCallId: tc.callId,
                canonicalArgs: parsedArgs,
                riskLevel: evalRes.riskLevel === 'LOW' ? 'MEDIUM' : evalRes.riskLevel,
                policyRuleId: evalRes.ruleId,
                summaryMarkdown: `\`${tc.toolName}\` ${this.deps.redactor.redactText(tc.argsJson).redacted}`,
              });

              await this.emit({
                kind: 'approval_required',
                sessionId: input.sessionId,
                runId: input.runId,
                approvalId: request.approvalId,
                riskLevel: request.riskLevel,
                summaryMarkdown: request.summaryMarkdown,
                tsMs: Date.now(),
              });

              const resolution = await waitForDecision();

              if (resolution.status === 'APPROVED_EXECUTING') {
                ctx.daos.sessions.updateTaskRunStatus(input.runId, 'RUNNING');
                const execRes = await this.invokeBundleTool(toolEntry.bundle, tc.toolName, parsedArgs, {
                  sessionId: input.sessionId,
                  runId: input.runId,
                  ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
                  ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
                  ...(evalRes.injectIgnoreScripts ? { injectIgnoreScripts: true } : {}),
                });
                resultContent = execRes.content;
                isError = Boolean(execRes.isError);
                ctx.daos.approvals.markTerminal(request.approvalId, isError ? 'FAILED' : 'EXECUTED');
              } else if (resolution.status === 'REVISED_REPLANNING') {
                ctx.daos.sessions.updateTaskRunStatus(input.runId, 'RUNNING');
                resultContent = `User requested revision instead of executing ${tc.toolName}: ${resolution.userInstruction ?? ''}`;
                isError = false;
              } else {
                ctx.daos.sessions.updateTaskRunStatus(input.runId, 'RUNNING');
                resultContent = `Approval ${resolution.status} for ${tc.toolName}${resolution.userInstruction ? `: ${resolution.userInstruction}` : ''}`;
                isError = true;
              }
            } else {
              const execRes = await this.invokeBundleTool(toolEntry.bundle, tc.toolName, parsedArgs, {
                sessionId: input.sessionId,
                runId: input.runId,
                ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
                ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
              });
              resultContent = execRes.content;
              isError = Boolean(execRes.isError);
            }
          }

          const safeResult = this.deps.redactor.redactText(resultContent).redacted;
          ctx.daos.sessions.appendMessage({
            sessionId: input.sessionId,
            runId: input.runId,
            role: 'tool',
            blocks: [
              {
                type: 'tool_result',
                callId: tc.callId,
                toolName: tc.toolName,
                isError,
                content: safeResult,
              },
            ],
          });

          await this.emit({
            kind: 'tool_result',
            sessionId: input.sessionId,
            runId: input.runId,
            stepIndex: step,
            callId: tc.callId,
            toolName: tc.toolName,
            isError,
            durationMs: Date.now() - toolStartMs,
            summary: safeResult.slice(0, 200),
            tsMs: Date.now(),
          });
        }
      }

      ctx.daos.sessions.updateTaskRunStatus(input.runId, 'COMPLETED');
      return {
        runId: input.runId,
        sessionId: input.sessionId,
        finalMarkdown: finalMarkdown || '已达到单轮最大工具步骤上限。',
        status: 'COMPLETED',
        usage: totalUsage,
        durationMs: Date.now() - startMs,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = err instanceof HubError ? err.code : 'SYS_INTERNAL_ERROR';
      ctx.daos.sessions.updateTaskRunStatus(input.runId, 'FAILED', {
        errorCode: code,
        errorMessage: msg,
      });
      await this.emit({
        kind: 'error',
        sessionId: input.sessionId,
        runId: input.runId,
        code,
        message: msg,
        tsMs: Date.now(),
      });
      return {
        runId: input.runId,
        sessionId: input.sessionId,
        finalMarkdown: `❌ 执行失败 (${code}): ${msg}`,
        status: 'FAILED',
        usage: totalUsage,
        durationMs: Date.now() - startMs,
      };
    }
  }

  private evaluateToolCall(
    toolName: string,
    args: Record<string, unknown>,
    defaultRiskTier: 0 | 1 | 2,
    input: AgentRunInput,
  ): PolicyEvaluation {
    if (toolName === 'read_file' || toolName === 'list_dir') {
      const target = typeof args['path'] === 'string' ? args['path'] : '.';
      return this.deps.policyGuard.evaluateReadFile(target, {
        ...(input.worktreePath ? { cwd: input.worktreePath } : {}),
        ...(input.tainted !== undefined ? { tainted: input.tainted } : {}),
      });
    }
    if (toolName === 'run_shell') {
      const cmd = typeof args['command'] === 'string' ? args['command'] : '';
      return this.deps.policyGuard.evaluateShellCommand(cmd, {
        ...(input.worktreePath ? { cwd: input.worktreePath } : {}),
        ...(input.tainted !== undefined ? { tainted: input.tainted } : {}),
      });
    }
    if (defaultRiskTier === 2) {
      return { tier: 'TIER_2_DENY', riskLevel: 'CRITICAL', ruleId: 'tool.default_tier2', reason: 'Tool marked Tier 2' };
    }
    if (defaultRiskTier === 1) {
      return { tier: 'TIER_1_APPROVAL', riskLevel: 'HIGH', ruleId: 'tool.default_tier1', reason: 'Tool requires Tier 1 approval' };
    }
    return { tier: 'TIER_0_ALLOW', riskLevel: 'LOW', ruleId: 'tool.default_tier0', reason: 'Tool allowed Tier 0' };
  }

  private async invokeBundleTool(
    bundle: ToolBundle,
    toolName: string,
    args: Record<string, unknown>,
    execCtx: {
      sessionId: string;
      runId: string;
      worktreePath?: string;
      abortSignal?: AbortSignal;
      injectIgnoreScripts?: boolean;
    },
  ): Promise<{ content: string; isError?: boolean }> {
    return bundle.executeTool(toolName, args, execCtx);
  }

  private async emit(event: AgentEvent): Promise<void> {
    this.deps.ctx.flightRecorder.record({
      sessionId: event.sessionId,
      runId: event.runId,
      moduleId: 'agent-runtime',
      kind:
        event.kind === 'tool_start' || event.kind === 'tool_result'
          ? 'tool_exec'
          : event.kind === 'approval_required'
            ? 'approval'
            : event.kind === 'error'
              ? 'error'
              : 'lifecycle',
      summary:
        event.kind === 'text_delta'
          ? `delta(${event.delta.length})`
          : event.kind === 'final'
            ? `final(${event.finalMarkdown.length})`
            : event.kind,
    });
    await this.deps.ctx.eventBus.emit('agent.event', event);
  }
}
