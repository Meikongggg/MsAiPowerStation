import crypto from 'node:crypto';
import fs from 'node:fs';
import { HubError } from '@powerstation/shared';
import type { PowerKernel } from '../kernel/power-kernel.js';
import type { ApprovalService } from '../security/approval-service.js';
import { SkillManager } from './skill-manager.js';

type SkillAction =
  | { kind: 'commit'; scope: 'global' | 'project'; name: string; markdown: string; baseSha256: string }
  | { kind: 'rollback'; scope: 'global' | 'project'; name: string; commitSha: string; baseSha256: string };

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export class SkillEvolutionService {
  private readonly unsubscribe: () => void;
  private readonly applying = new Set<string>();

  constructor(
    private readonly kernel: PowerKernel,
    private readonly approvalService: ApprovalService,
    readonly manager: SkillManager,
  ) {
    this.unsubscribe = kernel.ctx.eventBus.on('approval.updated', async ({ approvalId, status }) => {
      if (status === 'APPROVED_EXECUTING') await this.applyApproved(approvalId);
      else if (['REJECTED', 'REVISED_REPLANNING', 'EXPIRED', 'CANCELLED'].includes(status)) {
        const row = kernel.ctx.daos.approvals.getById(approvalId);
        if (row?.tool_name === 'skill_author') {
          kernel.ctx.daos.systemKv.delete(`skill:draft:${row.run_id}`);
          kernel.ctx.daos.sessions.updateTaskRunStatus(row.run_id, status === 'EXPIRED' ? 'EXPIRED' : 'CANCELLED');
        }
      }
    });
  }

  close(): void { this.unsubscribe(); }

  async resumeApproved(): Promise<void> {
    const rows = this.kernel.ctx.db.prepare("SELECT approval_id FROM approval_requests WHERE tool_name = 'skill_author' AND status = 'APPROVED_EXECUTING'").all() as Array<{ approval_id: string }>;
    for (const row of rows) await this.applyApproved(row.approval_id);
  }

  async propose(params: { scope: 'global' | 'project'; name: string; markdown: string; source: 'admin_ui' | 'dingtalk_chat' }) {
    if (params.markdown.length > 20_000) throw new HubError('CFG_VALIDATION_FAILED', 'Skill draft is too large', 422);
    const proposal = this.manager.proposeSkillDraft(params);
    const before = fs.existsSync(proposal.filePath) ? fs.readFileSync(proposal.filePath, 'utf8') : '';
    const action: SkillAction = { kind: 'commit', scope: params.scope, name: params.name, markdown: params.markdown, baseSha256: sha256(before) };
    return this.requestApproval(action, proposal.unifiedDiff, params.source);
  }

  async proposeRollback(params: { scope: 'global' | 'project'; name: string; commitSha: string; source: 'admin_ui' | 'dingtalk_chat' }) {
    if (!/^[a-f0-9]{7,40}$/.test(params.commitSha)) throw new HubError('CFG_VALIDATION_FAILED', 'Invalid commit SHA', 422);
    const current = this.manager.listSkills().find((s) => s.scope === params.scope && s.name === params.name);
    if (!current) throw new HubError('CFG_VALIDATION_FAILED', 'Skill not found', 404);
    const action: SkillAction = { kind: 'rollback', scope: params.scope, name: params.name, commitSha: params.commitSha, baseSha256: sha256(current.markdown) };
    return this.requestApproval(action, `回滚 ${params.scope}:${params.name} 至 ${params.commitSha}`, params.source);
  }

  private async requestApproval(action: SkillAction, diff: string, source: 'admin_ui' | 'dingtalk_chat') {
    if (this.kernel.isKillSwitchActive()) throw new HubError('SYS_KILL_SWITCH_ACTIVE', 'Global Kill Switch is active.', 503);
    const runId = `skill_${crypto.randomUUID()}`;
    const sessionId = 'skills:evolution';
    this.kernel.ctx.daos.sessions.upsertSession({ sessionId, shortId: null, sessionKey: sessionId, scopeType: 'global', title: 'Skills 显式进化' });
    this.kernel.ctx.daos.sessions.createTaskRun({ runId, sessionId, triggerSource: source, status: 'WAITING_APPROVAL' });
    this.kernel.ctx.daos.systemKv.setJson(`skill:draft:${runId}`, action);
    try {
      const { request } = await this.approvalService.createAndDispatch({
        runId, sessionId, shortId: null, stepIndex: 0, toolName: 'skill_author', toolCallId: runId,
        canonicalArgs: { kind: action.kind, scope: action.scope, name: action.name, draftSha256: sha256(JSON.stringify(action)) },
        riskLevel: 'HIGH', policyRuleId: 'skill.explicit_evolution',
        summaryMarkdown: `Skill ${action.kind === 'commit' ? '草案 Diff' : '回滚'}（审批后才写入）：\n\n\`\`\`diff\n${diff.slice(0, 10000)}\n\`\`\``,
      });
      return { approvalId: request.approvalId, runId, diff };
    } catch (error) {
      this.kernel.ctx.daos.systemKv.delete(`skill:draft:${runId}`);
      this.kernel.ctx.daos.sessions.updateTaskRunStatus(runId, 'FAILED');
      throw error;
    }
  }

  private async applyApproved(approvalId: string): Promise<void> {
    if (this.applying.has(approvalId)) return;
    const approval = this.kernel.ctx.daos.approvals.getById(approvalId);
    if (!approval || approval.tool_name !== 'skill_author' || approval.status !== 'APPROVED_EXECUTING') return;
    this.applying.add(approvalId);
    try {
      const action = this.kernel.ctx.daos.systemKv.getJson<SkillAction>(`skill:draft:${approval.run_id}`);
      if (!action) throw new Error('Skill draft missing');
      const canonical = JSON.parse(approval.canonical_args_json) as { draftSha256: string };
      if (sha256(JSON.stringify(action)) !== canonical.draftSha256) throw new Error('Skill draft changed after approval');
      const existing = this.manager.listSkills().find((s) => s.scope === action.scope && s.name === action.name);
      if (sha256(existing?.markdown ?? '') !== action.baseSha256) throw new Error('Skill changed since proposal');
      if (action.kind === 'commit') this.manager.commitSkillDraft(action);
      else this.manager.rollbackSkill(action.scope, action.name, action.commitSha);
      this.kernel.ctx.daos.approvals.markTerminal(approvalId, 'EXECUTED');
      this.kernel.ctx.daos.sessions.updateTaskRunStatus(approval.run_id, 'COMPLETED');
      this.kernel.ctx.daos.systemKv.delete(`skill:draft:${approval.run_id}`);
    } catch (error) {
      this.kernel.ctx.daos.approvals.markTerminal(approvalId, 'FAILED');
      this.kernel.ctx.daos.sessions.updateTaskRunStatus(approval.run_id, 'FAILED', { errorMessage: error instanceof Error ? error.message : String(error) });
      throw error;
    } finally {
      this.applying.delete(approvalId);
    }
  }
}
