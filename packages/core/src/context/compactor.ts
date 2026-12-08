import { execFileSync } from 'node:child_process';
import type { CanonicalMessage, WorkingState } from '@powerstation/shared';
import { estimateTokens } from './offloader.js';

export interface CompactionOptions {
  messages: CanonicalMessage[];
  contextWindowTokens?: number;
  highWatermarkTokens?: number;
  maxUncompactedTurns?: number;
  keepTailTurns?: number;
  summarizeFn: (olderMessages: CanonicalMessage[]) => Promise<string>;
}

export interface CompactionResult {
  compacted: boolean;
  summaryChunk?: string;
  keptMessages: CanonicalMessage[];
  compactedCount: number;
  estimatedTokensBefore: number;
}

export function estimateMessagesTokens(messages: CanonicalMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += estimateTokens(JSON.stringify(m.blocks));
  }
  return total;
}

function hasToolCall(msg: CanonicalMessage): boolean {
  return msg.blocks.some((b) => b.type === 'tool_call');
}

function isToolResultMsg(msg: CanonicalMessage): boolean {
  return msg.role === 'tool' || msg.blocks.some((b) => b.type === 'tool_result');
}

/**
 * 计算安全的切分索引：保留尾部最近 `keepTailTurns` 个完整用户轮次，
 * 且严禁拆散 `assistant(tool_call)` 与紧随的 `tool(tool_result)` 原子对（FR-MR-05）。
 */
export function findSafeCompactionSplitIndex(
  messages: CanonicalMessage[],
  keepTailTurns = 6,
): number {
  let userTurnsSeen = 0;
  let splitIdx = 0;

  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      userTurnsSeen += 1;
      if (userTurnsSeen === keepTailTurns) {
        splitIdx = i;
        break;
      }
    }
  }

  if (splitIdx <= 0) return 0;

  // Never start kept tail on a tool_result without its preceding assistant tool_call
  while (splitIdx > 0 && isToolResultMsg(messages[splitIdx]!)) {
    splitIdx -= 1;
  }
  // If the message right before splitIdx is an assistant tool_call whose result is at splitIdx, pull it in
  while (splitIdx > 0 && hasToolCall(messages[splitIdx - 1]!)) {
    splitIdx -= 1;
  }

  return splitIdx;
}

/**
 * T2.7 固定 50K 高水位 L1 批量压缩（FR-MR-05）：
 * - 钳位高水位：min(50_000, Math.floor(0.7 * contextWindow))
 * - 固定保留尾部 6 轮完整闭环，严禁拆散 tool_call/tool_result
 */
export async function maybeCompactMessages(options: CompactionOptions): Promise<CompactionResult> {
  const maxWin = options.contextWindowTokens ?? 200_000;
  const clampedWatermark = Math.min(options.highWatermarkTokens ?? 50_000, Math.floor(0.7 * maxWin));
  const maxTurns = options.maxUncompactedTurns ?? 25;
  const keepTailTurns = options.keepTailTurns ?? 6;

  const estimatedTokensBefore = estimateMessagesTokens(options.messages);
  const userTurnCount = options.messages.filter((m) => m.role === 'user').length;

  if (estimatedTokensBefore < clampedWatermark && userTurnCount <= maxTurns) {
    return {
      compacted: false,
      keptMessages: options.messages,
      compactedCount: 0,
      estimatedTokensBefore,
    };
  }

  const splitIdx = findSafeCompactionSplitIndex(options.messages, keepTailTurns);
  if (splitIdx <= 0) {
    return {
      compacted: false,
      keptMessages: options.messages,
      compactedCount: 0,
      estimatedTokensBefore,
    };
  }

  const older = options.messages.slice(0, splitIdx);
  const keptMessages = options.messages.slice(splitIdx);
  const summaryChunk = await options.summarizeFn(older);

  return {
    compacted: true,
    summaryChunk,
    keptMessages,
    compactedCount: older.length,
    estimatedTokensBefore,
  };
}

/**
 * 每次装配前由宿主机执行 `git status --short` 物理刷新 WorkingState.modifiedFiles（防模型幻觉）
 */
export function refreshWorkingStateFromGit(state: WorkingState, repoDir: string): WorkingState {
  try {
    const out = execFileSync('git', ['status', '--short'], {
      cwd: repoDir,
      encoding: 'utf8',
      timeout: 3000,
    });
    const files = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => line.slice(2).trim())
      .filter(Boolean);
    return {
      ...state,
      modifiedFiles: files,
      updatedAtMs: Date.now(),
    };
  } catch {
    return state;
  }
}
