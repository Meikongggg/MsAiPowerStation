import type { ModelTier } from '@powerstation/shared';

export interface InlineOverrideResult {
  overrideAlias?: string;
  cleanedText: string;
}

const INLINE_OVERRIDE_RE = /^@(L0|L1|L2|L3|codex|gemini)\b\s*/i;

export function parseInlineTierOverride(userText: string): InlineOverrideResult {
  const trimmed = userText.trim();
  const match = trimmed.match(INLINE_OVERRIDE_RE);
  if (!match?.[1]) {
    return { cleanedText: trimmed };
  }
  const tag = match[1].toUpperCase();
  const cleanedText = trimmed.slice(match[0].length).trim();
  if (tag === 'CODEX') return { overrideAlias: 'codex_cli:auto', cleanedText };
  if (tag === 'GEMINI') return { overrideAlias: 'gemini_cli:auto', cleanedText };
  return { overrideAlias: tag, cleanedText };
}

const L3_KEYWORDS_RE =
  /(?:死锁|架构重构|跨文件重构|根因分析|性能剖析|并发竞争|deadlock|refactor\s+architecture|race\s+condition|root\s+cause|deep\s+review)/i;
const L1_SIMPLE_RE = /^(?:你好|hello|hi|在吗|状态|总结一下|帮我翻译|谢谢)/i;

/**
 * <1ms 启发式三段式路由分类器（FR-MR-02）
 */
export function classifyTierHeuristic(
  userText: string,
  options: { isBackgroundStaticNode?: boolean; touchedFilesCount?: number } = {},
): ModelTier {
  if (options.isBackgroundStaticNode) return 'L1';
  const trimmed = userText.trim();
  if ((options.touchedFilesCount ?? 0) >= 5 || L3_KEYWORDS_RE.test(trimmed)) {
    return 'L3';
  }
  if (trimmed.length <= 32 && L1_SIMPLE_RE.test(trimmed)) {
    return 'L1';
  }
  return 'L2';
}

export interface EscalationDecision {
  shouldEscalate: boolean;
  nextTier: ModelTier;
  escalationCount: number;
  handoffNote?: string;
}

interface RunFailureState {
  lastErrorSig: string | null;
  consecutiveSameError: number;
  escalationCount: number;
  ruledOut: string[];
}

/**
 * 纵向 Auto-Escalation 跟踪器（FR-MR-02）：
 * 连续 2 轮相同报错/Tool Schema 校验失败触发 L2 -> L3，单任务硬上限最多自动升级 2 次。
 */
export class AutoEscalationTracker {
  private readonly runs = new Map<string, RunFailureState>();
  private readonly maxEscalationsPerTask: number;

  constructor(maxEscalationsPerTask = 2) {
    this.maxEscalationsPerTask = maxEscalationsPerTask;
  }

  recordFailure(
    runId: string,
    currentTier: ModelTier,
    errorSignature: string,
    hypothesisSummary?: string,
  ): EscalationDecision {
    const state: RunFailureState = this.runs.get(runId) ?? {
      lastErrorSig: null,
      consecutiveSameError: 0,
      escalationCount: 0,
      ruledOut: [],
    };

    if (state.lastErrorSig === errorSignature) {
      state.consecutiveSameError += 1;
    } else {
      state.lastErrorSig = errorSignature;
      state.consecutiveSameError = 1;
    }
    if (hypothesisSummary && !state.ruledOut.includes(hypothesisSummary)) {
      state.ruledOut.push(hypothesisSummary);
    }

    this.runs.set(runId, state);

    if (
      state.consecutiveSameError >= 2 &&
      state.escalationCount < this.maxEscalationsPerTask &&
      currentTier !== 'L3'
    ) {
      state.escalationCount += 1;
      state.consecutiveSameError = 0;
      const handoffNote = [
        `[Auto-Escalation #${state.escalationCount}: ${currentTier} -> L3]`,
        `Repeated error: ${errorSignature}`,
        state.ruledOut.length > 0 ? `Ruled out: ${state.ruledOut.join('; ')}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      return {
        shouldEscalate: true,
        nextTier: 'L3',
        escalationCount: state.escalationCount,
        handoffNote,
      };
    }

    return {
      shouldEscalate: false,
      nextTier: currentTier,
      escalationCount: state.escalationCount,
    };
  }

  recordSuccess(runId: string): void {
    const state = this.runs.get(runId);
    if (state) {
      state.lastErrorSig = null;
      state.consecutiveSameError = 0;
    }
  }

  clearRun(runId: string): void {
    this.runs.delete(runId);
  }
}
