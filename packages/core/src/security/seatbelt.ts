import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HubError } from '@powerstation/shared';

const MINIMAL_AGENT_SHELL_SB = `(version 1)
;; MsAiPowerStation - Strict Offline Seatbelt Profile (Phase 1 Minimal + S1-A)
;; Params (-D): WRITABLE_DIR, HOME_DIR, TMP_DIR

(deny default)

(allow process-fork)
(allow process-exec)
(allow signal (target same-sandbox))
(allow sysctl-read)
(allow file-read-metadata)

(allow mach-lookup
  (global-name "com.apple.system.logger")
  (global-name "com.apple.CoreServices.coreservicesd")
  (global-name "com.apple.FSEvents")
  (global-name "com.apple.bsd.dirhelper")
)

(allow file-read*
  (subpath "/bin")
  (subpath "/sbin")
  (subpath "/usr/bin")
  (subpath "/usr/sbin")
  (subpath "/usr/lib")
  (subpath "/usr/share")
  (subpath "/usr/libexec")
  (subpath "/usr/local")
  (subpath "/opt/homebrew")
  (subpath "/System/Library")
  (subpath "/Library/Frameworks")
  (subpath "/Library/Developer/CommandLineTools")
  (subpath "/private/var/db/timezone")
  (subpath "/private/etc/ssl")
  (literal "/private/etc/hosts")
  (literal "/private/etc/resolv.conf")
  (literal "/private/etc/localtime")
  (literal "/dev/null")
  (literal "/dev/zero")
  (literal "/dev/random")
  (literal "/dev/urandom")
  (literal "/dev/tty")
  (subpath "/dev/fd")
)

(allow file-read* file-write*
  (subpath (param "WRITABLE_DIR"))
  (subpath (param "TMP_DIR"))
  (subpath "/private/tmp")
  (subpath "/private/var/folders")
  (literal "/dev/null")
  (literal "/dev/tty")
)

;; Hard deny sensitive host areas
(deny file-read* file-write*
  (subpath (string-append (param "HOME_DIR") "/.ssh"))
  (subpath (string-append (param "HOME_DIR") "/.aws"))
  (subpath (string-append (param "HOME_DIR") "/.gnupg"))
  (subpath (string-append (param "HOME_DIR") "/.kube"))
  (subpath (string-append (param "HOME_DIR") "/.docker"))
  (subpath (string-append (param "HOME_DIR") "/Library/Keychains"))
  (subpath "/Library/Keychains")
  (subpath (string-append (param "HOME_DIR") "/Library/Application Support/Google/Chrome"))
  (subpath (string-append (param "HOME_DIR") "/Library/Application Support/Arc"))
  (subpath (string-append (param "HOME_DIR") "/Library/Safari"))
  (subpath (string-append (param "HOME_DIR") "/.agent-hub/data"))
  (subpath (string-append (param "HOME_DIR") "/.agent-hub/backups"))
  (subpath (string-append (param "HOME_DIR") "/.agent-hub/run"))
  (literal (string-append (param "HOME_DIR") "/.agent-hub/hub.yaml"))
  (literal (string-append (param "HOME_DIR") "/.agent-hub/policy.yaml"))
)

(deny network*)
`;

export function ensureSeatbeltProfile(sandboxDir: string): string {
  fs.mkdirSync(sandboxDir, { recursive: true, mode: 0o755 });
  const profilePath = path.join(sandboxDir, 'agent-shell.sb');
  if (!fs.existsSync(profilePath)) {
    fs.writeFileSync(profilePath, MINIMAL_AGENT_SHELL_SB, { encoding: 'utf8', mode: 0o644 });
  }
  return profilePath;
}

/** 最小化 Env Scrubbing（FR-SEC-04：绝不透传 process.env，零凭据注入） */
export function buildScrubbedShellEnv(tmpDir: string): Record<string, string> {
  return {
    PATH: process.env['PATH'] ?? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    HOME: os.homedir(),
    TMPDIR: tmpDir,
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    TERM: 'xterm-256color',
    NO_COLOR: '1',
    CI: 'true',
    GIT_CONFIG_NOSYSTEM: '1',
  };
}

export function killProcessGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // ESRCH: already exited
    }
  }, 500);
  timer.unref?.();
}

export interface SeatbeltExecOptions {
  command: string;
  args?: string[];
  sandboxDir: string;
  writableDir: string;
  runId: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  abortSignal?: AbortSignal;
  /** Only for tests running inside an already-sandboxed macOS harness (never used in prod) */
  allowDirectProcessGroupForNestedSandboxTest?: boolean;
}

export interface SeatbeltExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  pid: number | undefined;
}

/**
 * FR-SEC-04 / FR-SEC-06 受控 Shell 执行器：
 * - 强制通过 /usr/bin/sandbox-exec 运行 agent-shell.sb（严禁降级裸跑）
 * - detached: true 独立进程组，超时/取消时 process.kill(-pgid, 'SIGKILL') 清剿整个进程树
 */
export function runInSeatbelt(opts: SeatbeltExecOptions): Promise<SeatbeltExecResult> {
  const homeDir = fs.realpathSync(os.homedir());
  fs.mkdirSync(opts.writableDir, { recursive: true, mode: 0o700 });
  const writableReal = fs.realpathSync(opts.writableDir);
  const tmpDir = path.join(os.tmpdir(), `agent-${opts.runId}`);
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const tmpReal = fs.realpathSync(tmpDir);

  const useDirect = opts.allowDirectProcessGroupForNestedSandboxTest === true;
  if (!useDirect && !fs.existsSync('/usr/bin/sandbox-exec')) {
    throw new HubError(
      'SEC_SANDBOX_VIOLATION',
      'macOS /usr/bin/sandbox-exec is unavailable; refusing to execute shell unsandboxed.',
      500,
    );
  }

  const profilePath = ensureSeatbeltProfile(opts.sandboxDir);
  const env = buildScrubbedShellEnv(tmpReal);
  const spawnBin = useDirect ? opts.command : '/usr/bin/sandbox-exec';
  const spawnArgs = useDirect
    ? (opts.args ?? [])
    : [
        '-f',
        profilePath,
        '-D',
        `WRITABLE_DIR=${writableReal}`,
        '-D',
        `HOME_DIR=${homeDir}`,
        '-D',
        `TMP_DIR=${tmpReal}`,
        '--',
        opts.command,
        ...(opts.args ?? []),
      ];

  return new Promise((resolve, reject) => {
    const child = spawn(spawnBin, spawnArgs, {
      cwd: writableReal,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    const limit = opts.maxOutputBytes ?? 2 * 1024 * 1024;

    const append = (buf: Buffer, isErr: boolean) => {
      const chunk = buf.toString('utf8');
      if (isErr) {
        if (stderr.length < limit) stderr += chunk.slice(0, limit - stderr.length);
      } else {
        if (stdout.length < limit) stdout += chunk.slice(0, limit - stdout.length);
      }
    };

    child.stdout?.on('data', (d: Buffer) => append(d, false));
    child.stderr?.on('data', (d: Buffer) => append(d, true));

    const forceKillGroup = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // ESRCH: already gone
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      forceKillGroup();
    }, opts.timeoutMs ?? 60_000);

    const onAbort = () => {
      aborted = true;
      forceKillGroup();
    };
    opts.abortSignal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      clearTimeout(timer);
      opts.abortSignal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      opts.abortSignal?.removeEventListener('abort', onAbort);
      resolve({
        exitCode: code,
        stdout,
        stderr,
        timedOut,
        aborted,
        pid: child.pid,
      });
    });
  });
}
