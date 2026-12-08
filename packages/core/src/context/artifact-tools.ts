import fs from 'node:fs';
import path from 'node:path';
import { HubError } from '@powerstation/shared';

function resolveArtifactUriPath(runsDir: string, artifactUri: string): string {
  if (!artifactUri.startsWith('artifact://')) {
    throw new HubError('CFG_VALIDATION_FAILED', `Invalid artifact URI: ${artifactUri}`, 400);
  }
  const rel = artifactUri.slice('artifact://'.length);
  const slashIdx = rel.indexOf('/');
  if (slashIdx <= 0) {
    throw new HubError('CFG_VALIDATION_FAILED', `Malformed artifact URI: ${artifactUri}`, 400);
  }
  const runId = rel.slice(0, slashIdx);
  const fileName = rel.slice(slashIdx + 1);

  const baseRoot = path.resolve(runsDir);
  const target = path.resolve(baseRoot, runId, 'artifacts', fileName);
  if (!target.startsWith(baseRoot + path.sep)) {
    throw new HubError('SEC_POLICY_DENIED_TIER2', 'Artifact path traversal blocked', 403);
  }
  if (!fs.existsSync(target)) {
    throw new HubError('AR_ARTIFACT_NOT_FOUND', `Artifact not found: ${artifactUri}`, 404);
  }
  return target;
}

export function readArtifactSlice(
  runsDir: string,
  artifactUri: string,
  startLine = 1,
  maxLines = 80,
): { totalLines: number; startLine: number; endLine: number; content: string } {
  const filePath = resolveArtifactUriPath(runsDir, artifactUri);
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  const clampedStart = Math.max(1, startLine);
  const clampedCount = Math.min(Math.max(1, maxLines), 200);
  const slice = lines.slice(clampedStart - 1, clampedStart - 1 + clampedCount);
  return {
    totalLines: lines.length,
    startLine: clampedStart,
    endLine: clampedStart + slice.length - 1,
    content: slice.map((l, i) => `${clampedStart + i}: ${l}`).join('\n'),
  };
}

export function grepArtifactFile(
  runsDir: string,
  artifactUri: string,
  pattern: string,
  maxMatches = 30,
): { matches: Array<{ line: number; text: string }>; truncated: boolean } {
  const filePath = resolveArtifactUriPath(runsDir, artifactUri);
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  let re: RegExp;
  try {
    re = new RegExp(pattern, 'i');
  } catch {
    re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  }

  const matches: Array<{ line: number; text: string }> = [];
  let truncated = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (re.test(line)) {
      if (matches.length >= maxMatches) {
        truncated = true;
        break;
      }
      matches.push({ line: i + 1, text: line });
    }
  }
  return { matches, truncated };
}
