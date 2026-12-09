import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openHubDatabase, runMigrations, SessionsDao, WorktreesDao } from '../../db/index.js';
import { acquireRepoLock, computeRepoLockPath } from './repo-lock.js';
import { WorktreeManager } from './manager.js';

const tempDirs: string[] = [];

function createTempGitRepo(): { repoRoot: string; hubRoot: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-worktree-test-'));
  tempDirs.push(base);
  const repoRoot = path.join(base, 'repo');
  const hubRoot = path.join(base, 'hub');
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(hubRoot, { recursive: true });

  execFileSync('git', ['init', '-b', 'main'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoRoot });
  fs.writeFileSync(path.join(repoRoot, 'README.md'), '# Sample Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoRoot });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoRoot });

  return { repoRoot, hubRoot };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('T3.2 tools-worktree lifecycle, locking, and safe GC', () => {
  it('enforces repo lock mutual exclusion and cleans up stale PID locks', async () => {
    const { repoRoot, hubRoot } = createTempGitRepo();
    const locksDir = path.join(hubRoot, 'locks');

    const lock1 = await acquireRepoLock(locksDir, repoRoot, { timeoutMs: 500 });
    await expect(
      acquireRepoLock(locksDir, repoRoot, { timeoutMs: 120, pollIntervalMs: 20 }),
    ).rejects.toThrow(/Timed out/);
    lock1.release();

    // Simulate stale lock owned by dead PID
    const lockPath = computeRepoLockPath(locksDir, repoRoot);
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999_999, repoRoot, acquiredAtMs: Date.now() - 60_000 }),
      'utf8',
    );
    const lock2 = await acquireRepoLock(locksDir, repoRoot, { timeoutMs: 500 });
    expect(fs.existsSync(lock2.lockPath)).toBe(true);
    lock2.release();
  });

  it('creates isolated branch, preserves dirty worktree with orphan_backup.patch, blocks secret push, and removes clean worktree', async () => {
    const { repoRoot, hubRoot } = createTempGitRepo();
    const db = openHubDatabase(path.join(hubRoot, 'hub.db'));
    runMigrations(db);

    const sessions = new SessionsDao(db);
    sessions.upsertSession({
      sessionId: 'sess-wt-1',
      shortId: 1,
      sessionKey: 'github:pr:1',
      scopeType: 'task',
      title: 'Worktree test',
    });
    sessions.createTaskRun({
      runId: 'run-dirty',
      sessionId: 'sess-wt-1',
      triggerSource: 'webhook',
    });
    sessions.createTaskRun({
      runId: 'run-clean',
      sessionId: 'sess-wt-1',
      triggerSource: 'webhook',
    });

    const worktreesDao = new WorktreesDao(db);
    const manager = new WorktreeManager({ hubRoot, worktreesDao });

    // 1. Create dirty worktree
    const dirtyWt = await manager.createWorktree({
      runId: 'run-dirty',
      sessionId: 'sess-wt-1',
      repoSlug: 'sample-repo',
      repoRoot,
      source: 'github',
      shortId: 'pr42',
      slug: 'Fix Auth Bug',
    });
    expect(dirtyWt.branchName).toBe('agent/github/pr42-fix-auth-bug');
    expect(fs.existsSync(dirtyWt.worktreePath)).toBe(true);

    // Modify file with a synthetic secret -> pre-push scan must block (POLICY_DENY)
    const fakeSecret = 'sk-' + '1234567890abcdef1234567890abcdef';
    fs.writeFileSync(
      path.join(dirtyWt.worktreePath, 'README.md'),
      `# Modified\nAPI_KEY=${fakeSecret}\n`,
      'utf8',
    );
    expect(() => manager.scanDiffForSecrets(dirtyWt.worktreePath, dirtyWt.baseCommit)).toThrow(
      /Pre-push secret scan blocked push/,
    );

    // 2. Create clean worktree
    const cleanWt = await manager.createWorktree({
      runId: 'run-clean',
      sessionId: 'sess-wt-1',
      repoSlug: 'sample-repo',
      repoRoot,
      source: 'teambition',
      shortId: 'tb9',
      slug: 'clean-task',
    });

    // 3. Run GC: dirty worktree must NOT be deleted, must export orphan_backup.patch & mark ORPHANED_DIRTY
    const gcRes = await manager.gcWorktrees();
    expect(gcRes.removed).toContain('run-clean');
    expect(fs.existsSync(cleanWt.worktreePath)).toBe(false);
    expect(worktreesDao.getByRunId('run-clean')?.status).toBe('REMOVED');

    expect(gcRes.orphanedDirty).toHaveLength(1);
    const dirtyRecord = gcRes.orphanedDirty[0]!;
    expect(dirtyRecord.runId).toBe('run-dirty');
    expect(fs.existsSync(dirtyWt.worktreePath)).toBe(true);
    expect(fs.existsSync(dirtyRecord.patchPath)).toBe(true);
    expect(worktreesDao.getByRunId('run-dirty')?.status).toBe('ORPHANED_DIRTY');

    // Main repo remains completely untouched on main branch
    const mainStatus = execFileSync('git', ['status', '--porcelain'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    expect(mainStatus).toBe('');

    db.close();
  });
});
