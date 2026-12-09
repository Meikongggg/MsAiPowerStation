import type { SqliteDb } from '../connection.js';

export type WorktreeStatus =
  | 'CREATING'
  | 'ACTIVE'
  | 'PENDING_MERGE'
  | 'PR_OPENED'
  | 'MERGED'
  | 'ORPHANED_DIRTY'
  | 'CLEANUP_PENDING'
  | 'REMOVED';

export type WorktreeDepStrategy = 'apfs_clone' | 'pnpm_offline' | 'uv_venv' | 'none';

export interface WorktreeRow {
  run_id: string;
  session_id: string;
  repo_slug: string;
  repo_root: string;
  worktree_path: string;
  git_meta_dir: string;
  branch_name: string;
  base_ref: string;
  base_commit: string;
  status: WorktreeStatus;
  owner_pid: number | null;
  dep_strategy: WorktreeDepStrategy | null;
  created_at_ms: number;
  last_active_ms: number;
  removed_at_ms: number | null;
}

export interface UpsertWorktreeInput {
  runId: string;
  sessionId: string;
  repoSlug: string;
  repoRoot: string;
  worktreePath: string;
  gitMetaDir: string;
  branchName: string;
  baseRef: string;
  baseCommit: string;
  status?: WorktreeStatus;
  ownerPid?: number;
  depStrategy?: WorktreeDepStrategy;
}

export class WorktreesDao {
  constructor(private readonly db: SqliteDb) {}

  upsert(input: UpsertWorktreeInput): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO worktree_registry
          (run_id, session_id, repo_slug, repo_root, worktree_path, git_meta_dir,
           branch_name, base_ref, base_commit, status, owner_pid, dep_strategy,
           created_at_ms, last_active_ms, removed_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(run_id) DO UPDATE SET
           status = excluded.status,
           owner_pid = excluded.owner_pid,
           dep_strategy = excluded.dep_strategy,
           last_active_ms = excluded.last_active_ms`,
      )
      .run(
        input.runId,
        input.sessionId,
        input.repoSlug,
        input.repoRoot,
        input.worktreePath,
        input.gitMetaDir,
        input.branchName,
        input.baseRef,
        input.baseCommit,
        input.status ?? 'ACTIVE',
        input.ownerPid ?? process.pid,
        input.depStrategy ?? 'none',
        now,
        now,
      );
  }

  getByRunId(runId: string): WorktreeRow | undefined {
    return this.db
      .prepare(`SELECT * FROM worktree_registry WHERE run_id = ?`)
      .get(runId) as WorktreeRow | undefined;
  }

  listAll(limit = 100): WorktreeRow[] {
    return this.db
      .prepare(`SELECT * FROM worktree_registry ORDER BY created_at_ms DESC LIMIT ?`)
      .all(limit) as WorktreeRow[];
  }

  listByStatuses(statuses: WorktreeStatus[]): WorktreeRow[] {
    if (statuses.length === 0) return [];
    const placeholders = statuses.map(() => '?').join(', ');
    return this.db
      .prepare(
        `SELECT * FROM worktree_registry WHERE status IN (${placeholders}) ORDER BY last_active_ms ASC`,
      )
      .all(...statuses) as WorktreeRow[];
  }

  markStatus(runId: string, status: WorktreeStatus): void {
    const now = Date.now();
    const removedAt = status === 'REMOVED' ? now : null;
    this.db
      .prepare(
        `UPDATE worktree_registry
         SET status = ?, last_active_ms = ?, removed_at_ms = COALESCE(?, removed_at_ms)
         WHERE run_id = ?`,
      )
      .run(status, now, removedAt, runId);
  }

  touchActive(runId: string): void {
    this.db
      .prepare(`UPDATE worktree_registry SET last_active_ms = ? WHERE run_id = ?`)
      .run(Date.now(), runId);
  }
}
