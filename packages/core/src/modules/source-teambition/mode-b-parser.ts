import { AGENT_HUB_SIGNATURE_SUFFIX } from './anti-loop.js';

export interface ModeBTaskContext {
  detected: boolean;
  taskId?: string;
  projectId?: string;
  taskUrl?: string;
  titleHint?: string;
  rawExcerpt: string;
}

const TB_URL_RE =
  /https?:\/\/[^\s/]*teambition\.com\/(?:project\/([a-f0-9]{24})\/[^\s]*\/task\/([a-f0-9]{24})|task\/([a-f0-9]{24}))/i;
const TITLE_BRACKET_RE = /[【[]([^】\]]{2,80})[】\]]/;

/**
 * FR-WH-05 模式 B（零管理员权限半自动闭环）：
 * 当未配置 OpenAPI 凭据时，从钉钉单聊转发的 Teambition 链接或群通知文本直接抽取任务上下文。
 */
export function parseTeambitionModeBMessage(text: string): ModeBTaskContext {
  const trimmed = text.trim();
  const urlMatch = TB_URL_RE.exec(trimmed);
  const titleMatch = TITLE_BRACKET_RE.exec(trimmed);

  const projectId = urlMatch?.[1];
  const taskId = urlMatch?.[2] ?? urlMatch?.[3];
  const taskUrl = urlMatch?.[0];
  const mentionsTeambition = /teambition/i.test(trimmed);

  return {
    detected: Boolean(taskId || mentionsTeambition),
    ...(taskId ? { taskId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(taskUrl ? { taskUrl } : {}),
    ...(titleMatch?.[1] ? { titleHint: titleMatch[1].trim() } : {}),
    rawExcerpt: trimmed.slice(0, 600),
  };
}

export function formatModeBCommentDraft(params: {
  taskId?: string;
  summary: string;
  rootCause: string;
  suggestedFix: string;
}): string {
  return [
    params.taskId ? `> 关联 Teambition 任务：\`${params.taskId}\`（可直接复制回填）` : '> 可直接复制回填至 Teambition 评论：',
    '',
    `**排查结论**：${params.summary}`,
    `**根因定位**：${params.rootCause}`,
    `**建议修复**：${params.suggestedFix}`,
    '',
    AGENT_HUB_SIGNATURE_SUFFIX,
  ].join('\n');
}
