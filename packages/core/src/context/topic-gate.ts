import type { SessionsDao } from '../db/index.js';

export interface TopicGateInput {
  userText: string;
  currentSessionId: string;
  lastTurnAtMs: number;
  nowMs?: number;
  pausedSessions?: Array<{ sessionId: string; title: string }>;
  classifyWithL1?: (input: {
    userText: string;
    currentSessionId: string;
    pausedSessions: Array<{ sessionId: string; title: string }>;
  }) => Promise<{
    decision: 'CONTINUE' | 'NEW_TASK' | 'RESUME_PAUSED';
    confidence: number;
    targetSessionId?: string;
    suggestedTitle?: string;
  }>;
}

export interface TopicGateEvaluation {
  decision: 'CONTINUE' | 'NEW_TASK' | 'RESUME_PAUSED';
  confidence: number;
  skippedL1: boolean;
  targetSessionId: string;
  previousSessionId?: string;
  suggestedTitle?: string;
}

const STRONG_CONTINUITY_RE =
  /(?:继续|好的|按第\s*\d+|跑下测试|跑一下测试|这个报错|那个错误|再试一次|确认|可以|没问题|就这样|go ahead|continue|looks good|run tests)/i;

const CONTINUITY_WINDOW_MS = 15 * 60_000;
const SWITCH_CONFIDENCE_THRESHOLD = 0.85;

/**
 * T2.9 强连续性偏置 Topic Gate（FR-AR-02）：
 * - 短句 (<15 字) 或强指代短语且距上轮 <15 分钟：跳过 L1 强制延续当前会话；
 * - 其余走 L1 三分类，仅 confidence > 0.85 才切题，并附 previousSessionId 支持一键合并纠错。
 */
export async function evaluateTopicGate(input: TopicGateInput): Promise<TopicGateEvaluation> {
  const now = input.nowMs ?? Date.now();
  const trimmed = input.userText.trim();
  const withinWindow = now - input.lastTurnAtMs < CONTINUITY_WINDOW_MS;

  if (withinWindow && (trimmed.length < 15 || STRONG_CONTINUITY_RE.test(trimmed))) {
    return {
      decision: 'CONTINUE',
      confidence: 1,
      skippedL1: true,
      targetSessionId: input.currentSessionId,
    };
  }

  if (!input.classifyWithL1) {
    return {
      decision: 'CONTINUE',
      confidence: 0.5,
      skippedL1: true,
      targetSessionId: input.currentSessionId,
    };
  }

  try {
    const res = await input.classifyWithL1({
      userText: trimmed,
      currentSessionId: input.currentSessionId,
      pausedSessions: input.pausedSessions ?? [],
    });

    if (res.decision !== 'CONTINUE' && res.confidence > SWITCH_CONFIDENCE_THRESHOLD) {
      return {
        decision: res.decision,
        confidence: res.confidence,
        skippedL1: false,
        targetSessionId: res.targetSessionId ?? `task:${now}`,
        previousSessionId: input.currentSessionId,
        ...(res.suggestedTitle ? { suggestedTitle: res.suggestedTitle } : {}),
      };
    }

    return {
      decision: 'CONTINUE',
      confidence: res.confidence,
      skippedL1: false,
      targetSessionId: input.currentSessionId,
    };
  } catch {
    return {
      decision: 'CONTINUE',
      confidence: 0,
      skippedL1: false,
      targetSessionId: input.currentSessionId,
    };
  }
}

/**
 * `[↩ 合并回上一任务]` 一键纠错合并：将误切题首轮消息迁回 previousSessionId 并归档误建会话。
 */
export function mergeMistakenTopicSwitch(
  sessionsDao: SessionsDao,
  mistakenSessionId: string,
  previousSessionId: string,
): { mergedMessages: number } {
  const mistakenMsgs = sessionsDao.listActiveMessages(mistakenSessionId);

  for (const m of mistakenMsgs) {
    const blocks = JSON.parse(m.blocks_json);
    sessionsDao.appendMessage({
      sessionId: previousSessionId,
      ...(m.run_id ? { runId: m.run_id } : {}),
      role: m.role,
      blocks,
      tokenEstimate: m.token_estimate,
    });
  }

  sessionsDao.updateStatus(previousSessionId, 'ACTIVE');
  sessionsDao.updateStatus(mistakenSessionId, 'ARCHIVED');
  return { mergedMessages: mistakenMsgs.length };
}
