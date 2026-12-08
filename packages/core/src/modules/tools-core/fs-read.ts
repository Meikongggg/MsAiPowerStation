import fs from 'node:fs';
import path from 'node:path';
import type { PolicyGuard } from '../../security/policy-guard.js';
import type { SecretRedactor } from '../../security/redactor.js';

const MAX_READ_BYTES = 128 * 1024;

export function executeReadFile(
  args: Record<string, unknown>,
  deps: { policyGuard: PolicyGuard; redactor: SecretRedactor; cwd?: string },
): { content: string; isError: boolean } {
  const filePath = typeof args['path'] === 'string' ? args['path'] : '';
  if (!filePath) {
    return { content: 'Error: missing required string argument "path"', isError: true };
  }

  const evalRes = deps.policyGuard.evaluateReadFile(
    filePath,
    deps.cwd ? { cwd: deps.cwd } : undefined,
  );
  if (evalRes.tier === 'TIER_2_DENY') {
    return { content: `Blocked by PolicyGuard (${evalRes.ruleId}): ${evalRes.reason}`, isError: true };
  }

  const resolved = deps.cwd ? path.resolve(deps.cwd, filePath) : path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    return { content: `Error: file not found: ${resolved}`, isError: true };
  }

  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    return { content: `Error: path is not a regular file: ${resolved}`, isError: true };
  }

  const fd = fs.openSync(resolved, 'r');
  try {
    const len = Math.min(stat.size, MAX_READ_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    let text = buf.toString('utf8');
    if (stat.size > MAX_READ_BYTES) {
      text += `\n\n[Truncated at ${MAX_READ_BYTES} bytes of ${stat.size} total]`;
    }
    return { content: deps.redactor.redactText(text).redacted, isError: false };
  } finally {
    fs.closeSync(fd);
  }
}

export function executeListDir(
  args: Record<string, unknown>,
  deps: { policyGuard: PolicyGuard; redactor: SecretRedactor; cwd?: string },
): { content: string; isError: boolean } {
  const dirPath = typeof args['path'] === 'string' && args['path'].trim() ? args['path'] : '.';

  const evalRes = deps.policyGuard.evaluateReadFile(
    dirPath,
    deps.cwd ? { cwd: deps.cwd } : undefined,
  );
  if (evalRes.tier === 'TIER_2_DENY') {
    return { content: `Blocked by PolicyGuard (${evalRes.ruleId}): ${evalRes.reason}`, isError: true };
  }

  const resolved = deps.cwd ? path.resolve(deps.cwd, dirPath) : path.resolve(dirPath);
  if (!fs.existsSync(resolved)) {
    return { content: `Error: directory not found: ${resolved}`, isError: true };
  }

  const entries = fs.readdirSync(resolved, { withFileTypes: true });
  const lines = entries
    .slice(0, 200)
    .map((e) => `${e.isDirectory() ? '[dir]' : '[file]'} ${e.name}`);
  if (entries.length > 200) {
    lines.push(`... (${entries.length - 200} more entries omitted)`);
  }
  return { content: deps.redactor.redactText(lines.join('\n')).redacted, isError: false };
}
