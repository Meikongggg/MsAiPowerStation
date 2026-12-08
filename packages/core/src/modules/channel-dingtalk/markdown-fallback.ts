import { HubError, type ApprovalRequest, type StreamUpdateIntent } from '@powerstation/shared';
import type { DingTalkApiErrorDetails } from './openapi-client.js';

const FALLBACK_COOLDOWN_MS = 10 * 60 * 1000; // 10 min

const PERMISSION_OR_TEMPLATE_ERRORS = [
  'spaceId is illegal',
  'Forbidden.AccessDenied',
  'CardTemplateNotPublished',
  'InvalidTemplateId',
];

export function isCardFallbackTriggerError(err: unknown): boolean {
  if (!(err instanceof HubError)) return false;
  if (err.code === 'DT_CARD_RATE_LIMITED') return true;
  const details = err.details as DingTalkApiErrorDetails | undefined;
  const text = `${err.message} ${details?.code ?? ''} ${details?.body ?? ''}`;
  return PERMISSION_OR_TEMPLATE_ERRORS.some((token) => text.includes(token));
}

export interface ParsedFallbackApprovalReply {
  decision: 'approve' | 'reject' | 'revise';
  operatorInstruction?: string;
}

/**
 * 解析降级审批消息的引用回复文本（FR-DT-05）：
 * - `批准` / `同意` / `ok` -> approve
 * - `拒绝 <理由>` -> reject
 * - `重做 <补充指令>` -> revise
 */
export function parseFallbackApprovalReply(text: string): ParsedFallbackApprovalReply | null {
  const trimmed = text.trim();
  if (/^(批准|同意|通过|approve|yes)$/i.test(trimmed)) {
    return { decision: 'approve' };
  }
  const rejectMatch = trimmed.match(/^(?:拒绝|驳回|reject)(?:\s+([\s\S]+))?$/i);
  if (rejectMatch) {
    const reason = rejectMatch[1]?.trim();
    return reason ? { decision: 'reject', operatorInstruction: reason } : { decision: 'reject' };
  }
  const reviseMatch = trimmed.match(/^(?:重做|修改|补充|revise)\s+([\s\S]+)$/i);
  if (reviseMatch?.[1]?.trim()) {
    return { decision: 'revise', operatorInstruction: reviseMatch[1].trim() };
  }
  return null;
}

/**
 * FR-DT-05 单聊卡片失败自动降级 Markdown 兜底 + 10 分钟冷却自愈管理器
 */
export class MarkdownFallbackManager {
  private imRobotFallbackUntilMs = 0;

  isInCooldown(nowMs = Date.now()): boolean {
    return nowMs < this.imRobotFallbackUntilMs;
  }

  getCooldownUntilMs(): number {
    return this.imRobotFallbackUntilMs;
  }

  triggerCooldown(nowMs = Date.now(), durationMs = FALLBACK_COOLDOWN_MS): void {
    this.imRobotFallbackUntilMs = nowMs + durationMs;
  }

  clearCooldown(): void {
    this.imRobotFallbackUntilMs = 0;
  }

  renderStreamStartMarkdown(intent: StreamUpdateIntent): { title: string; text: string } {
    const tag = intent.shortId ? `[${intent.shortId}] ` : '';
    return {
      title: `开始执行 ${tag}${intent.title}`,
      text: `⏳ **开始执行 ${tag}${intent.title}**\n\n> 当前处于 Markdown 简洁模式，完成后将推送最终结果。`,
    };
  }

  renderStreamFinalMarkdown(intent: StreamUpdateIntent): { title: string; text: string } {
    const tag = intent.shortId ? `[${intent.shortId}] ` : '';
    const statusIcon =
      intent.phase === 'completed' ? '✅' : intent.phase === 'failed' ? '❌' : '🛑';
    const footer = intent.metaFooter ? `\n\n---\n_${intent.metaFooter}_` : '';
    return {
      title: `${statusIcon} ${tag}${intent.title}`,
      text: `### ${statusIcon} ${tag}${intent.title}\n\n${intent.contentMarkdown}${footer}`,
    };
  }

  renderApprovalMarkdown(request: ApprovalRequest, shortId: string | null): { title: string; text: string } {
    const shortCode = `APR-${request.approvalId.slice(-4).toUpperCase()}`;
    const taskPrefix = shortId ? `[${shortId}] ` : '';
    const expiresStr = new Date(request.expiresAtMs).toISOString().slice(11, 16);
    return {
      title: `🔴 [降级模式] 高危审批 ${shortCode}`,
      text: [
        `### 🔴 [降级模式] 高危审批 · Tier 1`,
        `**任务**：${taskPrefix}${request.sessionId}`,
        `**工具**：\`${request.toolName}\`（风险：${request.riskLevel}）`,
        `**详情**：\n${request.summaryMarkdown}`,
        `**审批码**：\`${shortCode}\`（${expiresStr} UTC 超时自动安全拒绝）`,
        '',
        `> 请 **引用本消息** 回复：\`批准\` / \`拒绝 <理由>\` / \`重做 <补充指令>\``,
      ].join('\n'),
    };
  }
}
