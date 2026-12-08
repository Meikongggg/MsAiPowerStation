import { execFileSync, spawn } from 'node:child_process';

export interface GeminiCliRunOptions {
  bin?: string;
  extraArgs?: string[];
  prompt: string;
  cwd?: string;
  model?: string;
  mode?: 'plan' | 'accept-edits' | 'auto';
  silenceTimeoutMs?: number;
  totalTimeoutMs?: number;
  abortSignal?: AbortSignal;
  onChunk?: (text: string) => void;
}

export interface GeminiCliRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: 'silence' | 'total' | null;
  aborted: boolean;
  rateLimited: boolean;
}

const GEMINI_RATE_LIMIT_RE =
  /(?:429|RESOURCE_EXHAUSTED|rate[\s_-]*limit|quota exceeded|too many requests)/i;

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

export function isGeminiRateLimitOutput(text: string): boolean {
  return GEMINI_RATE_LIMIT_RE.test(text);
}

export function probeGeminiCliBinary(bin = 'agy'): { ok: boolean; detail: string } {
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
 * S1-A 隔离执行 Antigravity CLI (`agy`) 子进程（复用 Google AI Pro 订阅额度）：
 * - 非交互无头模式：`agy -p <prompt> --output-format text --mode plan`（默认只读模式防绕过 PolicyGuard）；
 * - stdout 严格承载正文，stderr 承载诊断/报错；
 * - detached 独立进程组 + 90s 无输出静默看门狗 + 600s 总时长上限，超时 kill(-pgid, SIGKILL)。
 */
export function runGeminiCliProcess(options: GeminiCliRunOptions): Promise<GeminiCliRunResult> {
  const bin = options.bin ?? 'agy';
  const silenceMs = options.silenceTimeoutMs ?? 90_000;
  const totalMs = options.totalTimeoutMs ?? 600_000;
  const mode = options.mode ?? 'plan';

  const args: string[] = options.extraArgs
    ? [...options.extraArgs]
    : [
        '-p',
        options.prompt,
        '--output-format',
        'text',
        '--mode',
        mode,
        ...(options.model && options.model !== 'auto' ? ['--model', options.model] : []),
      ];

  return new Promise<GeminiCliRunResult>((resolve) => {
    const child = spawn(bin, args, {
      cwd: options.cwd ?? process.cwd(),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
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
        rateLimited: isGeminiRateLimitOutput(stderr),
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
        rateLimited: code !== 0 && isGeminiRateLimitOutput(combined),
      });
    });
  });
}
