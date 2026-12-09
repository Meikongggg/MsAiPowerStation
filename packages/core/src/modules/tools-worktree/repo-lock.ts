import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HubError } from '@powerstation/shared';

export interface RepoLockHandle {
  lockPath: string;
  release: () => void;
}

export interface AcquireRepoLockOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
}

interface LockPayload {
  pid: number;
  repoRoot: string;
  acquiredAtMs: number;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export function computeRepoLockPath(locksDir: string, repoRoot: string): string {
  const real = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  const hash = crypto.createHash('sha256').update(real).digest('hex').slice(0, 12);
  return path.join(locksDir, `${hash}.lock`);
}

function tryStealStaleLock(lockPath: string): boolean {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LockPayload>;
    if (typeof parsed.pid === 'number' && !isPidAlive(parsed.pid)) {
      fs.unlinkSync(lockPath);
      return true;
    }
  } catch {
    // If the file disappeared or is unreadable/corrupt, ignore and let caller retry
  }
  return false;
}

/**
 * FR-SEC-01 主仓 .git 操作互斥锁：
 * - 锁文件路径 `~/.agent-hub/locks/<sha256(repo_root)[0..12]>.lock`
 * - 默认 15s 超时 + 自动 stale PID 清理
 */
export async function acquireRepoLock(
  locksDir: string,
  repoRoot: string,
  opts?: AcquireRepoLockOptions,
): Promise<RepoLockHandle> {
  fs.mkdirSync(locksDir, { recursive: true, mode: 0o700 });
  const lockPath = computeRepoLockPath(locksDir, repoRoot);
  const timeoutMs = opts?.timeoutMs ?? 15_000;
  const pollIntervalMs = opts?.pollIntervalMs ?? 50;
  const deadline = Date.now() + timeoutMs;

  const payload: LockPayload = {
    pid: process.pid,
    repoRoot: path.resolve(repoRoot),
    acquiredAtMs: Date.now(),
  };

  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(payload), 'utf8');
      } finally {
        fs.closeSync(fd);
      }

      let released = false;
      return {
        lockPath,
        release: () => {
          if (released) return;
          released = true;
          try {
            fs.unlinkSync(lockPath);
          } catch {
            // already removed
          }
        },
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw err;
      }

      if (tryStealStaleLock(lockPath)) {
        continue;
      }

      if (Date.now() >= deadline) {
        throw new HubError(
          'WT_LOCK_TIMEOUT',
          `Timed out waiting ${timeoutMs}ms for repo lock: ${lockPath}`,
          409,
        );
      }

      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }
  }
}
