import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HubError } from '@powerstation/shared';

export type SeatbeltProfileKind = 'shell' | 'cli';

const SHARED_READ_ALLOWLIST = `(allow process-fork)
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
)`;

const SHARED_SENSITIVE_DENYLIST = `;; Hard deny sensitive host areas (FR-SEC-04)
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
  (literal (string-append (param "HOME_DIR") "/.agent-hub/run/console.token"))
  (literal (string-append (param "HOME_DIR") "/.agent-hub/hub.yaml"))
  (literal (string-append (param "HOME_DIR") "/.agent-hub/policy.yaml"))
)`;

export const AGENT_SHELL_SB = `(version 1)
;; MsAiPowerStation - Strict Offline Seatbelt Profile (agent-shell.sb)
;; Params (-D): WRITABLE_DIR, HOME_DIR, TMP_DIR, GIT_WORKTREE_META_DIR, GIT_AGENT_REFS_DIR

(deny default)

${SHARED_READ_ALLOWLIST}

(allow file-read* file-write*
  (subpath (param "WRITABLE_DIR"))
  (subpath (param "TMP_DIR"))
  (subpath (param "GIT_WORKTREE_META_DIR"))
  (subpath (param "GIT_AGENT_REFS_DIR"))
  (subpath "/private/tmp")
  (subpath "/private/var/folders")
  (literal "/dev/null")
  (literal "/dev/tty")
)

${SHARED_SENSITIVE_DENYLIST}

(deny network*)
`;

export const AGENT_CLI_SB = `(version 1)
;; MsAiPowerStation - Controlled Pro CLI Seatbelt Profile (agent-cli.sb)
;; Allows Codex / Gemini CLI auth state + outbound HTTPS 443 / DNS 53 only.
;; Explicitly blocks loopback (127.0.0.1 / ::1), IMDS (169.254.169.254), inbound & bind.
;; Params (-D): WRITABLE_DIR, HOME_DIR, TMP_DIR, GIT_WORKTREE_META_DIR, GIT_AGENT_REFS_DIR

(deny default)

${SHARED_READ_ALLOWLIST}

(allow file-read* file-write*
  (subpath (param "WRITABLE_DIR"))
  (subpath (param "TMP_DIR"))
  (subpath (param "GIT_WORKTREE_META_DIR"))
  (subpath (param "GIT_AGENT_REFS_DIR"))
  (subpath (string-append (param "HOME_DIR") "/.codex"))
  (subpath (string-append (param "HOME_DIR") "/.gemini"))
  (subpath "/private/tmp")
  (subpath "/private/var/folders")
  (literal "/dev/null")
  (literal "/dev/tty")
)

;; DNS + outbound HTTPS 443 only
(allow network-outbound
  (literal "/private/var/run/mDNSResponder")
  (remote ip "*:53")
  (remote tcp "*:443")
)

;; Block SSRF / local admin console / cloud metadata / listening sockets
(deny network-inbound)
(deny network-bind)
(deny network-outbound
  (remote ip "127.0.0.1:*")
  (remote ip "::1:*")
  (remote ip "169.254.169.254:*")
)

${SHARED_SENSITIVE_DENYLIST}
`;

export function ensureSeatbeltProfiles(sandboxDir: string): {
  shellProfilePath: string;
  cliProfilePath: string;
} {
  fs.mkdirSync(sandboxDir, { recursive: true, mode: 0o755 });
  const shellProfilePath = path.join(sandboxDir, 'agent-shell.sb');
  const cliProfilePath = path.join(sandboxDir, 'agent-cli.sb');
  fs.writeFileSync(shellProfilePath, AGENT_SHELL_SB, { encoding: 'utf8', mode: 0o644 });
  fs.writeFileSync(cliProfilePath, AGENT_CLI_SB, { encoding: 'utf8', mode: 0o644 });
  return { shellProfilePath, cliProfilePath };
}

export function ensureSeatbeltProfile(sandboxDir: string): string {
  return ensureSeatbeltProfiles(sandboxDir).shellProfilePath;
}

/**
 * 最小化 Env Scrubbing（FR-SEC-04：绝不透传 process.env，按角色白名单构造，受控 Shell 零凭据）
 */
export function buildScrubbedEnv(
  role: SeatbeltProfileKind,
  tmpDir: string,
): Record<string, string> {
  const base: Record<string, string> = {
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

  if (role === 'cli') {
    // Allow explicit proxy vars only if configured for outbound HTTPS CLI access
    for (const proxyKey of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy']) {
      const val = process.env[proxyKey];
      if (val) base[proxyKey] = val;
    }
  }

  return base;
}

/** Backward-compatible alias for shell role */
export function buildScrubbedShellEnv(tmpDir: string): Record<string, string> {
  return buildScrubbedEnv('shell', tmpDir);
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
  profile?: SeatbeltProfileKind;
  gitWorktreeMetaDir?: string;
  gitAgentRefsDir?: string;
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
 * FR-SEC-04 / FR-SEC-06 受控执行器：
 * - 强制通过 /usr/bin/sandbox-exec 运行 agent-shell.sb 或 agent-cli.sb（严禁降级裸跑）
 * - detached: true 独立进程组，超时/取消时 process.kill(-pgid, 'SIGKILL') 清剿整个进程树
 */
export function runInSeatbelt(opts: SeatbeltExecOptions): Promise<SeatbeltExecResult> {
  const homeDir = fs.realpathSync(os.homedir());
  fs.mkdirSync(opts.writableDir, { recursive: true, mode: 0o700 });
  const writableReal = fs.realpathSync(opts.writableDir);
  const tmpDir = path.join(os.tmpdir(), `agent-${opts.runId}`);
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const tmpReal = fs.realpathSync(tmpDir);

  const gitMetaReal =
    opts.gitWorktreeMetaDir && fs.existsSync(opts.gitWorktreeMetaDir)
      ? fs.realpathSync(opts.gitWorktreeMetaDir)
      : tmpReal;
  const gitRefsReal =
    opts.gitAgentRefsDir && fs.existsSync(opts.gitAgentRefsDir)
      ? fs.realpathSync(opts.gitAgentRefsDir)
      : tmpReal;

  const profileKind: SeatbeltProfileKind = opts.profile ?? 'shell';
  const useDirect = opts.allowDirectProcessGroupForNestedSandboxTest === true;
  if (!useDirect && !fs.existsSync('/usr/bin/sandbox-exec')) {
    throw new HubError(
      'SEC_SANDBOX_VIOLATION',
      'macOS /usr/bin/sandbox-exec is unavailable; refusing to execute shell unsandboxed.',
      500,
    );
  }

  const profiles = ensureSeatbeltProfiles(opts.sandboxDir);
  const profilePath = profileKind === 'cli' ? profiles.cliProfilePath : profiles.shellProfilePath;
  const env = buildScrubbedEnv(profileKind, tmpReal);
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
        '-D',
        `GIT_WORKTREE_META_DIR=${gitMetaReal}`,
        '-D',
        `GIT_AGENT_REFS_DIR=${gitRefsReal}`,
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
