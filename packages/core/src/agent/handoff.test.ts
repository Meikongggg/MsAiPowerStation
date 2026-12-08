import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CliSessionRef, HandoffPack } from '@powerstation/shared';
import {
  archiveHandoffResult,
  decideCliResume,
  readGitHeadCommit,
  writeHandoffContextPack,
} from './handoff.js';

describe('T2.10 Hybrid dual-engine Handoff & C2 Resume decision', () => {
  let tmpDir: string;
  let repoDir: string;
  let runsDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msai-t210-'));
    repoDir = path.join(tmpDir, 'repo');
    runsDir = path.join(tmpDir, 'runs');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });
    execFileSync('git', ['init'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 1;\n', 'utf8');
    execFileSync('git', ['add', 'app.ts'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces C2 resume matrix: allows tight same-engine resume, forces fresh after 2 consecutive failures or engine switch', () => {
    const head = readGitHeadCommit(repoDir);
    const t0 = 1_700_000_000_000;
    const prev: CliSessionRef = {
      engine: 'codex',
      cliSessionId: 'cli_1',
      worktreePath: repoDir,
      headCommit: head,
      lastUsedAtMs: t0,
      estimatedContextRatio: 0.3,
      consecutiveFailures: 0,
    };

    expect(
      decideCliResume({
        previousRef: prev,
        targetEngine: 'codex',
        worktreePath: repoDir,
        currentHeadCommit: head,
        isTightFollowUp: true,
        nowMs: t0 + 10 * 60_000,
      }).shouldResume,
    ).toBe(true);

    // 2 consecutive failures -> force fresh
    expect(
      decideCliResume({
        previousRef: { ...prev, consecutiveFailures: 2 },
        targetEngine: 'codex',
        worktreePath: repoDir,
        currentHeadCommit: head,
        isTightFollowUp: true,
        nowMs: t0 + 10 * 60_000,
      }).reason,
    ).toBe('consecutive_failures_threshold_reached');

    // Engine switch -> force fresh
    expect(
      decideCliResume({
        previousRef: prev,
        targetEngine: 'gemini',
        worktreePath: repoDir,
        currentHeadCommit: head,
        isTightFollowUp: true,
        nowMs: t0 + 10 * 60_000,
      }).reason,
    ).toBe('engine_switched');
  });

  it('writes C3 Context Pack and samples changedFiles via host git diff', () => {
    const pack: HandoffPack = {
      runId: 'run_h1',
      sessionId: 'task:2',
      engine: 'codex',
      worktreePath: repoDir,
      objective: 'Bump version constant to 2',
      acceptanceCriteria: ['app.ts exports v = 2'],
      scopeConstraints: ['Only edit app.ts'],
      pinnedEvidence: ['Old value was 1'],
      ruledOutHypotheses: [],
      recentTurnSummaries: ['User asked to bump v'],
      attachmentLocalPaths: [],
    };

    const written = writeHandoffContextPack(pack);
    expect(fs.existsSync(written.filePath)).toBe(true);
    expect(written.markdown).toContain('Bump version constant to 2');

    // Simulate CLI editing app.ts
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 2;\nexport const ok = true;\n', 'utf8');

    const result = archiveHandoffResult({
      runsDir,
      pack,
      status: 'success',
      cliSessionId: 'cli_sess_1',
      rawTranscript: 'Edited app.ts successfully',
      summary: 'Updated v to 2 and exported ok.',
    });

    expect(result.sampledByHostGitDiff).toBe(true);
    expect(result.changedFiles).toEqual([{ path: 'app.ts', additions: 2, deletions: 1 }]);
    expect(fs.existsSync(result.artifactPointers.transcriptPath)).toBe(true);
    expect(result.artifactPointers.patchPath && fs.existsSync(result.artifactPointers.patchPath)).toBe(true);
  });
});
