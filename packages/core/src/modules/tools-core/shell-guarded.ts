import path from 'node:path';
import type { SecretRedactor } from '../../security/redactor.js';
import { runInSeatbelt } from '../../security/seatbelt.js';

export interface RunShellGuardedOptions {
  command: string;
  runId: string;
  sandboxDir: string;
  writableDir: string;
  redactor: SecretRedactor;
  injectIgnoreScripts?: boolean;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  /** Test-only flag when running inside an already-sandboxed macOS harness */
  allowDirectForNestedSandboxTest?: boolean;
}

function appendIgnoreScriptsIfNeeded(command: string, inject: boolean): string {
  if (!inject) return command;
  if (command.includes('--ignore-scripts')) return command;
  return `${command} --ignore-scripts`;
}

/**
 * 受控 Shell 执行器（T1.10 / FR-SEC-04 / FR-SEC-06）：
 * - 强制经 macOS Seatbelt（agent-shell.sb）+ detached 独立进程组运行
 * - 供应链防投毒：命中包安装命令时自动注入 --ignore-scripts
 * - stdout/stderr 出站前经 SecretRedactor 强脱敏
 */
export async function executeGuardedShell(
  opts: RunShellGuardedOptions,
): Promise<{ content: string; isError: boolean; exitCode: number | null; pid: number | undefined }> {
  const finalCmd = appendIgnoreScriptsIfNeeded(opts.command, Boolean(opts.injectIgnoreScripts));

  const res = await runInSeatbelt({
    command: '/bin/sh',
    args: ['-c', finalCmd],
    sandboxDir: opts.sandboxDir,
    writableDir: path.resolve(opts.writableDir),
    runId: opts.runId,
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
    ...(opts.allowDirectForNestedSandboxTest
      ? { allowDirectProcessGroupForNestedSandboxTest: true }
      : {}),
  });

  const combined = [
    res.stdout.trim(),
    res.stderr.trim() ? `[stderr]\n${res.stderr.trim()}` : '',
    res.timedOut ? '[TIMED_OUT: process group killed]' : '',
    res.aborted ? '[ABORTED: process group killed]' : '',
  ]
    .filter(Boolean)
    .join('\n');

  const redacted = opts.redactor.redactText(combined || `(exit code ${res.exitCode ?? -1})`).redacted;
  return {
    content: redacted,
    isError: res.timedOut || res.aborted || res.exitCode !== 0,
    exitCode: res.exitCode,
    pid: res.pid,
  };
}
