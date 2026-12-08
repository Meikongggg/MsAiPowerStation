import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { CliSessionRef, HandoffPack, HandoffResult } from '@powerstation/shared';

export interface ResumeDecisionInput {
  previousRef?: CliSessionRef;
  targetEngine: 'codex' | 'gemini';
  worktreePath: string;
  currentHeadCommit: string;
  isTightFollowUp: boolean;
  nowMs?: number;
}

export interface ResumeDecision {
  shouldResume: boolean;
  reason: string;
}

const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

/**
 * 锁定策略 C2：智能 resume vs Fresh 判定矩阵（FR-AR-01）
 * 仅当同引擎 + 同 worktree + 2h 内 + 上下文 <70% + HEAD 未被外部改动 + 连续失败 <2 + 紧耦合微调全部满足时复用 resume。
 */
export function decideCliResume(input: ResumeDecisionInput): ResumeDecision {
  const prev = input.previousRef;
  if (!prev) return { shouldResume: false, reason: 'no_previous_cli_session' };
  if (prev.engine !== input.targetEngine) return { shouldResume: false, reason: 'engine_switched' };
  if (path.resolve(prev.worktreePath) !== path.resolve(input.worktreePath)) {
    return { shouldResume: false, reason: 'worktree_changed' };
  }
  const now = input.nowMs ?? Date.now();
  if (now - prev.lastUsedAtMs > TWO_HOURS_MS) {
    return { shouldResume: false, reason: 'session_stale_over_2h' };
  }
  if (prev.estimatedContextRatio >= 0.7) {
    return { shouldResume: false, reason: 'context_ratio_over_70pct' };
  }
  if (prev.headCommit !== input.currentHeadCommit) {
    return { shouldResume: false, reason: 'head_commit_changed' };
  }
  if (prev.consecutiveFailures >= 2) {
    return { shouldResume: false, reason: 'consecutive_failures_threshold_reached' };
  }
  if (!input.isTightFollowUp) {
    return { shouldResume: false, reason: 'not_tight_followup' };
  }
  return { shouldResume: true, reason: 'all_resume_conditions_satisfied' };
}

/**
 * 锁定策略 C3：将去程最小完备 Context Pack 写入 `<worktree>/.agent-hub/handoff/<run_id>.md`
 */
export function writeHandoffContextPack(pack: HandoffPack): { filePath: string; markdown: string } {
  const handoffDir = path.join(pack.worktreePath, '.agent-hub', 'handoff');
  fs.mkdirSync(handoffDir, { recursive: true, mode: 0o700 });
  const filePath = path.join(handoffDir, `${pack.runId}.md`);

  const lines = [
    `# Agent Hub Handoff Pack (${pack.runId})`,
    '',
    `- **Engine**: ${pack.engine}`,
    `- **Session**: ${pack.sessionId}`,
    `- **Objective**: ${pack.objective}`,
    '',
    '## Acceptance Criteria',
    ...(pack.acceptanceCriteria.length > 0
      ? pack.acceptanceCriteria.map((c) => `- ${c}`)
      : ['- Complete the objective cleanly with tests passing.']),
    '',
    '## Scope Constraints',
    ...(pack.scopeConstraints.length > 0
      ? pack.scopeConstraints.map((c) => `- ${c}`)
      : ['- Stay strictly inside this worktree; do not run forbidden Tier 2 commands.']),
    '',
    '## Pinned Evidence',
    ...(pack.pinnedEvidence.length > 0 ? pack.pinnedEvidence.map((e) => `- ${e}`) : ['- None']),
    '',
    '## Ruled-Out Hypotheses',
    ...(pack.ruledOutHypotheses.length > 0
      ? pack.ruledOutHypotheses.map((h) => `- ${h}`)
      : ['- None']),
    '',
    '## Recent Turns (max 5)',
    ...(pack.recentTurnSummaries.length > 0
      ? pack.recentTurnSummaries.slice(-5).map((t, i) => `${i + 1}. ${t}`)
      : ['1. Initial handoff']),
  ];

  if (pack.attachmentLocalPaths.length > 0) {
    lines.push('', '## Local Media Attachments', ...pack.attachmentLocalPaths.map((p) => `- ${p}`));
  }

  const markdown = lines.join('\n') + '\n';
  fs.writeFileSync(filePath, markdown, { encoding: 'utf8', mode: 0o600 });
  return { filePath, markdown };
}

export function readGitHeadCommit(worktreePath: string): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: worktreePath,
      encoding: 'utf8',
      timeout: 3000,
    }).trim();
  } catch {
    return 'unknown';
  }
}

/**
 * 宿主机物理采样优先（FR-AR-01）：直接由宿主机在 worktree 运行 `git diff --numstat` 采样真实变更文件
 */
export function sampleWorktreeGitDiff(worktreePath: string): {
  changedFiles: Array<{ path: string; additions: number; deletions: number }>;
  patchText: string;
} {
  try {
    const numstat = execFileSync('git', ['diff', '--numstat'], {
      cwd: worktreePath,
      encoding: 'utf8',
      timeout: 5000,
    });
    const changedFiles: Array<{ path: string; additions: number; deletions: number }> = [];
    for (const raw of numstat.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const adds = Number.parseInt(parts[0] ?? '0', 10);
      const dels = Number.parseInt(parts[1] ?? '0', 10);
      const filePath = parts.slice(2).join('\t');
      changedFiles.push({
        path: filePath,
        additions: Number.isFinite(adds) ? adds : 0,
        deletions: Number.isFinite(dels) ? dels : 0,
      });
    }
    const patchText = execFileSync('git', ['diff'], {
      cwd: worktreePath,
      encoding: 'utf8',
      timeout: 5000,
    });
    return { changedFiles, patchText };
  } catch {
    return { changedFiles: [], patchText: '' };
  }
}

export interface BuildHandoffResultInput {
  runsDir: string;
  pack: HandoffPack;
  status: HandoffResult['status'];
  cliSessionId: string;
  rawTranscript: string;
  summary: string;
  previousFailures?: number;
  verification?: HandoffResult['verification'];
}

export function archiveHandoffResult(input: BuildHandoffResultInput): HandoffResult {
  const artifactsDir = path.join(input.runsDir, input.pack.runId, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });

  const transcriptPath = path.join(artifactsDir, `handoff_${input.pack.engine}.log`);
  fs.writeFileSync(transcriptPath, input.rawTranscript, { encoding: 'utf8', mode: 0o600 });

  const { changedFiles, patchText } = sampleWorktreeGitDiff(input.pack.worktreePath);
  let patchPath: string | undefined;
  if (patchText.trim()) {
    patchPath = path.join(artifactsDir, `handoff_${input.pack.engine}.patch`);
    fs.writeFileSync(patchPath, patchText, { encoding: 'utf8', mode: 0o600 });
  }

  const headCommit = readGitHeadCommit(input.pack.worktreePath);
  const consecutiveFailures =
    input.status === 'success' ? 0 : (input.previousFailures ?? 0) + 1;

  return {
    status: input.status,
    cliSessionRef: {
      engine: input.pack.engine,
      cliSessionId: input.cliSessionId,
      worktreePath: input.pack.worktreePath,
      headCommit,
      lastUsedAtMs: Date.now(),
      estimatedContextRatio: Math.min(0.95, input.rawTranscript.length / 200_000),
      consecutiveFailures,
    },
    summary: input.summary.slice(0, 1500),
    changedFiles,
    sampledByHostGitDiff: true,
    ...(input.verification ? { verification: input.verification } : {}),
    artifactPointers: {
      transcriptPath,
      ...(patchPath ? { patchPath } : {}),
    },
  };
}
