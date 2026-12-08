import { execFileSync, spawn } from 'node:child_process';

export interface CodexRunOptions {
  bin?: string;
  extraArgs?: string[];
  prompt: string;
  cwd?: string;
  model?: string;
  disableNestedSandbox?: boolean;
  silenceTimeoutMs?: number;
  totalTimeoutMs?: number;
  abortSignal?: AbortSignal;
  onChunk?: (text: string) => void;
}

export interface CodexRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: 'silence' | 'total' | null;
  aborted: boolean;
  rateLimited: boolean;
}

const RATE_LIMIT_RE = /(?:429|rate[\s_-]*limit|too many requests|usage limit|quota exceeded)/i;

function killProcessGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already exited
    }
  }
}

export function isRateLimitOutput(text: string): boolean {
  return RATE_LIMIT_RE.test(text);
}

export function probeCodexBinary(bin = 'codex'): { ok: boolean; detail: string } {
  try {
    const out = execFileSync(bin, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
    }).trim();
    return { ok: true, detail: out || `${bin} available` };
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * S1-A 隔离执行 Codex CLI 子进程：
 * - 禁用外挂 MCP 配置（-c mcp_servers={}），防止绕过 PolicyGuard；
 * - 严禁嵌套 Seatbelt（外层启用沙箱时显式关闭内层沙箱）；
 * - detached 独立进程组 + 90s 无输出静默看门狗 + 600s 总时长上限，超时 kill(-pgid, SIGKILL)。
 */
export function runCodexCliProcess(options: CodexRunOptions): Promise<CodexRunResult> {
  const bin = options.bin ?? 'codex';
  const silenceMs = options.silenceTimeoutMs ?? 90_000;
  const totalMs = options.totalTimeoutMs ?? 600_000;

  const args: string[] = options.extraArgs
    ? [...options.extraArgs]
    : [
        'exec',
        '--skip-git-repo-check',
        '-c',
        'mcp_servers={}',
        '--sandbox',
        options.disableNestedSandbox ? 'danger-full-access' : 'read-only',
        ...(options.model && options.model !== 'auto' ? ['-m', options.model] : []),
        options.prompt,
      ];

  return new Promise<CodexRunResult>((resolve) => {
    const child = spawn(bin, args, {
      cwd: options.cwd ?? process.cwd(),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CODEX_DISABLE_MCP: '1',
      },
    });

    let stdout = '';
    let stderr = '';
    let timedOut: 'silence' | 'total' | null = null;
    let aborted = false;
    let settled = false;

    let silenceTimer: NodeJS.Timeout | null = null;
    let totalTimer: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (silenceTimer) clearTimeout(silenceTimer);
      if (totalTimer) clearTimeout(totalTimer);
      if (options.abortSignal) {
        options.abortSignal.removeEventListener('abort', onAbort);
      }
    };

    const resetSilence = () => {
      if (silenceTimer) clearTimeout(silenceTimer);
      silenceTimer = setTimeout(() => {
        timedOut = 'silence';
        killProcessGroup(child.pid);
      }, silenceMs);
      silenceTimer.unref?.();
    };

    const onAbort = () => {
      aborted = true;
      killProcessGroup(child.pid);
    };

    if (options.abortSignal) {
      if (options.abortSignal.aborted) {
        onAbort();
      } else {
        options.abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    }

    resetSilence();
    totalTimer = setTimeout(() => {
      timedOut = 'total';
      killProcessGroup(child.pid);
    }, totalMs);
    totalTimer.unref?.();

    child.stdout?.on('data', (buf: Buffer) => {
      resetSilence();
      const text = buf.toString('utf8');
      stdout += text;
      options.onChunk?.(text);
    });

    child.stderr?.on('data', (buf: Buffer) => {
      resetSilence();
      stderr += buf.toString('utf8');
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: null,
        stdout,
        stderr: stderr ? `${stderr}\n${err.message}` : err.message,
        timedOut,
        aborted,
        rateLimited: isRateLimitOutput(stderr),
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const combined = `${stdout}\n${stderr}`;
      resolve({
        exitCode: code,
        stdout,
        stderr,
        timedOut,
        aborted,
        rateLimited: code !== 0 && isRateLimitOutput(combined),
      });
    });
  });
}
