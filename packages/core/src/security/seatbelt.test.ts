import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_CLI_SB, AGENT_SHELL_SB, buildScrubbedEnv, ensureSeatbeltProfiles } from './seatbelt.js';
import { runSeatbeltSelfTest } from './seatbelt-selftest.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T3.3 Dual-profile Seatbelt, Env Scrubbing & 4-item Self-Test', () => {
  it('writes both agent-shell.sb and agent-cli.sb with mandatory security directives', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-sb-test-'));
    tempDirs.push(dir);

    const { shellProfilePath, cliProfilePath } = ensureSeatbeltProfiles(dir);
    expect(fs.existsSync(shellProfilePath)).toBe(true);
    expect(fs.existsSync(cliProfilePath)).toBe(true);

    const shellContent = fs.readFileSync(shellProfilePath, 'utf8');
    const cliContent = fs.readFileSync(cliProfilePath, 'utf8');

    expect(shellContent).toBe(AGENT_SHELL_SB);
    expect(shellContent).toContain('(deny default)');
    expect(shellContent).toContain('(deny network*)');
    expect(shellContent).toContain('GIT_WORKTREE_META_DIR');
    expect(shellContent).toContain('GIT_AGENT_REFS_DIR');
    expect(shellContent).toContain('/.ssh');
    expect(shellContent).toContain('/.agent-hub/run/console.token');

    expect(cliContent).toBe(AGENT_CLI_SB);
    expect(cliContent).toContain('(deny default)');
    expect(cliContent).toContain('/.codex');
    expect(cliContent).toContain('/.gemini');
    expect(cliContent).toContain('(remote tcp "*:443")');
    expect(cliContent).toContain('(remote ip "127.0.0.1:*")');
    expect(cliContent).toContain('(remote ip "::1:*")');
    expect(cliContent).toContain('(remote ip "169.254.169.254:*")');
    expect(cliContent).toContain('(deny network-inbound)');
    expect(cliContent).toContain('(deny network-bind)');
  });

  it('scrubs all host secrets from child process environment', () => {
    const prevOpenAi = process.env['OPENAI_API_KEY'];
    const prevAws = process.env['AWS_SECRET_ACCESS_KEY'];
    const prevProxy = process.env['HTTPS_PROXY'];
    process.env['OPENAI_API_KEY'] = 'sk-should-never-leak';
    process.env['AWS_SECRET_ACCESS_KEY'] = 'aws-should-never-leak';
    process.env['HTTPS_PROXY'] = 'http://127.0.0.1:7890';

    try {
      const shellEnv = buildScrubbedEnv('shell', '/tmp/agent-test');
      expect(shellEnv['OPENAI_API_KEY']).toBeUndefined();
      expect(shellEnv['AWS_SECRET_ACCESS_KEY']).toBeUndefined();
      expect(shellEnv['HTTPS_PROXY']).toBeUndefined();
      expect(shellEnv['TMPDIR']).toBe('/tmp/agent-test');
      expect(shellEnv['GIT_CONFIG_NOSYSTEM']).toBe('1');

      const cliEnv = buildScrubbedEnv('cli', '/tmp/agent-test');
      expect(cliEnv['OPENAI_API_KEY']).toBeUndefined();
      expect(cliEnv['AWS_SECRET_ACCESS_KEY']).toBeUndefined();
      expect(cliEnv['HTTPS_PROXY']).toBe('http://127.0.0.1:7890');
    } finally {
      if (prevOpenAi === undefined) delete process.env['OPENAI_API_KEY'];
      else process.env['OPENAI_API_KEY'] = prevOpenAi;
      if (prevAws === undefined) delete process.env['AWS_SECRET_ACCESS_KEY'];
      else process.env['AWS_SECRET_ACCESS_KEY'] = prevAws;
      if (prevProxy === undefined) delete process.env['HTTPS_PROXY'];
      else process.env['HTTPS_PROXY'] = prevProxy;
    }
  });

  it('passes 4-item macOS Seatbelt smoke self-test', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-sb-selftest-dir-'));
    tempDirs.push(dir);

    const report = await runSeatbeltSelfTest(dir);
    expect(report.ok).toBe(true);
    expect(report.checks).toHaveLength(4);
    expect(report.checks.every((c) => c.ok)).toBe(true);
  });
});
