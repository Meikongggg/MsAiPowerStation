import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HubError } from '@powerstation/shared';
import type { WorktreeDepStrategy, WorktreeRow, WorktreesDao } from '../../db/index.js';
import { SecretRedactor } from '../../security/redactor.js';
import { acquireRepoLock } from './repo-lock.js';

export interface CreateWorktreeOptions {
  runId: string;
  sessionId: string;
  repoSlug: string;
  repoRoot: string;
  source: string;
  shortId: string;
  slug: string;
  baseRef?: string;
  depStrategy?: WorktreeDepStrategy;
}

export interface CreatedWorktreeInfo {
  runId: string;
  branchName: string;
  worktreePath: string;
  gitMetaDir: string;
  baseRef: string;
  baseCommit: string;
  depStrategy: WorktreeDepStrategy;
}

export interface WorktreeGcResult {
  checked: number;
  removed: string[];
  orphanedDirty: Array<{ runId: string; worktreePath: string; patchPath: string }>;
  skipped: string[];
}

export interface WorktreeManagerOptions {
  hubRoot: string;
  worktreesDao?: WorktreesDao;
  redactor?: SecretRedactor;
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return cleaned || 'task';
}

export function buildAgentBranchName(source: string, shortId: string, slug: string): string {
  return `agent/${sanitizeSegment(source)}/${sanitizeSegment(shortId)}-${sanitizeSegment(slug)}`;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function sha256File(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function resolveGitMetaDir(worktreePath: string): string {
  const dotGit = path.join(worktreePath, '.git');
  if (fs.existsSync(dotGit) && fs.statSync(dotGit).isFile()) {
    const content = fs.readFileSync(dotGit, 'utf8').trim();
    const match = /^gitdir:\s*(.+)$/.exec(content);
    if (match?.[1]) {
      return path.resolve(worktreePath, match[1].trim());
    }
  }
  return dotGit;
}

/**
 * FR-SEC-01 / MOD-003 Worktree 隔离生命周期与防丢数据 GC 管理器：
 * - 所有主仓 .git 操作强制经 acquireRepoLock 互斥
 * - 分支强制命名为 agent/<source>/<short_id>-<slug>，严禁直改 main/master
 * - 依赖复用严禁 ln -s、严禁复制 .env*、严禁 CoW 克隆 .venv
 * - 脏 worktree 绝不直接删除：先导 orphan_backup.patch 并标 ORPHANED_DIRTY
 * - 推送前强跑 SecretRedactor Diff 扫描，命中密钥直接 Tier 2 阻断
 */
export class WorktreeManager {
  private readonly locksDir: string;
  private readonly worktreesDir: string;
  private readonly runsDir: string;
  private readonly dao?: WorktreesDao;
  private readonly redactor: SecretRedactor;

  constructor(opts: WorktreeManagerOptions) {
    this.locksDir = path.join(opts.hubRoot, 'locks');
    this.worktreesDir = path.join(opts.hubRoot, 'worktrees');
    this.runsDir = path.join(opts.hubRoot, 'runs');
    if (opts.worktreesDao) this.dao = opts.worktreesDao;
    this.redactor = opts.redactor ?? new SecretRedactor();
  }

  async createWorktree(opts: CreateWorktreeOptions): Promise<CreatedWorktreeInfo> {
    const repoRoot = fs.realpathSync(opts.repoRoot);
    const baseRef = opts.baseRef ?? 'HEAD';
    const branchName = buildAgentBranchName(opts.source, opts.shortId, opts.slug);
    const depStrategy: WorktreeDepStrategy = opts.depStrategy ?? 'none';

    fs.mkdirSync(this.worktreesDir, { recursive: true, mode: 0o700 });
    const worktreePath = path.join(
      this.worktreesDir,
      `${sanitizeSegment(opts.repoSlug)}-${sanitizeSegment(opts.runId)}`,
    );

    const lock = await acquireRepoLock(this.locksDir, repoRoot);
    let baseCommit: string;
    let gitMetaDir: string;
    try {
      baseCommit = runGit(repoRoot, ['rev-parse', baseRef]);
      runGit(repoRoot, ['worktree', 'add', '-b', branchName, worktreePath, baseCommit]);
      gitMetaDir = resolveGitMetaDir(worktreePath);
    } finally {
      lock.release();
    }

    this.setupDependencies(repoRoot, worktreePath, depStrategy);

    this.dao?.upsert({
      runId: opts.runId,
      sessionId: opts.sessionId,
      repoSlug: opts.repoSlug,
      repoRoot,
      worktreePath,
      gitMetaDir,
      branchName,
      baseRef,
      baseCommit,
      status: 'ACTIVE',
      ownerPid: process.pid,
      depStrategy,
    });

    return {
      runId: opts.runId,
      branchName,
      worktreePath,
      gitMetaDir,
      baseRef,
      baseCommit,
      depStrategy,
    };
  }

  private setupDependencies(
    repoRoot: string,
    worktreePath: string,
    strategy: WorktreeDepStrategy,
  ): void {
    if (strategy === 'none') return;

    if (strategy === 'pnpm_offline') {
      if (fs.existsSync(path.join(worktreePath, 'pnpm-lock.yaml'))) {
        execFileSync('pnpm', ['install', '--offline', '--prefer-offline', '--ignore-scripts'], {
          cwd: worktreePath,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      }
      return;
    }

    if (strategy === 'apfs_clone') {
      const srcModules = path.join(repoRoot, 'node_modules');
      const dstModules = path.join(worktreePath, 'node_modules');
      const srcLock = sha256File(path.join(repoRoot, 'package-lock.json'));
      const dstLock = sha256File(path.join(worktreePath, 'package-lock.json'));
      if (fs.existsSync(srcModules) && !fs.existsSync(dstModules) && srcLock && srcLock === dstLock) {
        execFileSync('cp', ['-cR', srcModules, dstModules], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      }
      return;
    }

    if (strategy === 'uv_venv') {
      // Strictly recreate isolated venv via uv; NEVER CoW-clone .venv
      if (fs.existsSync(path.join(worktreePath, 'pyproject.toml'))) {
        execFileSync('uv', ['venv'], { cwd: worktreePath, stdio: ['ignore', 'pipe', 'pipe'] });
        execFileSync('uv', ['sync', '--offline'], {
          cwd: worktreePath,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      }
    }
  }

  getDirtyState(worktreePath: string, baseCommit: string): {
    hasUncommitted: boolean;
    unpushedCommits: number;
    porcelain: string;
  } {
    if (!fs.existsSync(worktreePath)) {
      return { hasUncommitted: false, unpushedCommits: 0, porcelain: '' };
    }
    const porcelain = runGit(worktreePath, ['status', '--porcelain']);
    let unpushedCommits = 0;
    try {
      const countRaw = runGit(worktreePath, ['rev-list', '--count', `${baseCommit}..HEAD`]);
      unpushedCommits = Number(countRaw) || 0;
    } catch {
      unpushedCommits = 0;
    }
    return {
      hasUncommitted: porcelain.length > 0,
      unpushedCommits,
      porcelain,
    };
  }

  /**
   * 推送前强跑 SecretRedactor Diff 扫描：命中任意真实密钥直接 Tier 2 阻断。
   */
  scanDiffForSecrets(worktreePath: string, baseCommit: string): {
    clean: boolean;
    diff: string;
  } {
    const diff = runGit(worktreePath, ['diff', baseCommit]);
    const scan = this.redactor.redactText(diff);
    if (scan.count > 0) {
      throw new HubError(
        'SEC_POLICY_DENIED_TIER2',
        `Pre-push secret scan blocked push: detected ${scan.count} potential secret(s) (${scan.rules.join(', ')}).`,
        403,
      );
    }
    return { clean: true, diff };
  }

  exportOrphanPatch(runId: string, worktreePath: string, baseCommit: string): string {
    const runDir = path.join(this.runsDir, runId);
    fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const patchPath = path.join(runDir, 'orphan_backup.patch');

    const trackedDiff = runGit(worktreePath, ['diff', baseCommit]);
    const untracked = runGit(worktreePath, ['ls-files', '--others', '--exclude-standard']);
    const sections = [trackedDiff];
    if (untracked) {
      sections.push(`\n# Untracked files present at GC time:\n${untracked}\n`);
    }
    fs.writeFileSync(patchPath, sections.join('\n'), { encoding: 'utf8', mode: 0o600 });
    return patchPath;
  }

  async gcWorktrees(opts?: {
    maxIdleMs?: number;
    runIds?: string[];
    forceDeleteConfirmed?: boolean;
  }): Promise<WorktreeGcResult> {
    const result: WorktreeGcResult = {
      checked: 0,
      removed: [],
      orphanedDirty: [],
      skipped: [],
    };
    if (!this.dao) return result;

    const candidates: WorktreeRow[] = opts?.runIds
      ? opts.runIds
          .map((id) => this.dao!.getByRunId(id))
          .filter((r): r is WorktreeRow => r !== undefined)
      : this.dao.listByStatuses(['ACTIVE', 'PENDING_MERGE', 'CLEANUP_PENDING', 'ORPHANED_DIRTY']);

    const now = Date.now();
    const maxIdleMs = opts?.maxIdleMs ?? 0;

    for (const row of candidates) {
      result.checked += 1;
      if (!opts?.runIds && maxIdleMs > 0 && now - row.last_active_ms < maxIdleMs) {
        result.skipped.push(row.run_id);
        continue;
      }

      if (!fs.existsSync(row.worktree_path)) {
        this.dao.markStatus(row.run_id, 'REMOVED');
        result.removed.push(row.run_id);
        continue;
      }

      const dirty = this.getDirtyState(row.worktree_path, row.base_commit);
      if ((dirty.hasUncommitted || dirty.unpushedCommits > 0) && !opts?.forceDeleteConfirmed) {
        const patchPath = this.exportOrphanPatch(row.run_id, row.worktree_path, row.base_commit);
        this.dao.markStatus(row.run_id, 'ORPHANED_DIRTY');
        result.orphanedDirty.push({
          runId: row.run_id,
          worktreePath: row.worktree_path,
          patchPath,
        });
        continue;
      }

      const lock = await acquireRepoLock(this.locksDir, row.repo_root);
      try {
        runGit(row.repo_root, ['worktree', 'remove', '--force', row.worktree_path]);
      } finally {
        lock.release();
      }
      this.dao.markStatus(row.run_id, 'REMOVED');
      result.removed.push(row.run_id);
    }

    return result;
  }
}
