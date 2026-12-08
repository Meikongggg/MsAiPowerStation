import fs from 'node:fs';
import path from 'node:path';
import type { OffloadedOutput } from '@powerstation/shared';

export interface OffloadOptions {
  runsDir: string;
  runId: string;
  stepIndex: number;
  toolName: string;
  rawOutput: string;
  redactFn?: (text: string) => string;
  tokenThreshold?: number;
  lineThreshold?: number;
}

export interface OffloadResult {
  wasOffloaded: boolean;
  inlineContent: string;
  offloaded?: OffloadedOutput;
}

const HIGHLIGHT_RE = /(?:FAIL|ERROR|Exception|TypeError|ReferenceError|SyntaxError|AssertionError)/i;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function buildCompactPreview(lines: string[], artifactUri: string): string {
  const head = lines.slice(0, 4);
  const tail = lines.slice(-4);
  const errorLines: string[] = [];

  for (let i = 0; i < lines.length && errorLines.length < 6; i++) {
    const line = lines[i]!;
    if (HIGHLIGHT_RE.test(line)) {
      errorLines.push(`L${i + 1}: ${line.slice(0, 140)}`);
    }
  }

  const parts: string[] = [
    `[Offloaded ${lines.length} lines -> ${artifactUri}]`,
    `Head:\n${head.map((l) => l.slice(0, 120)).join('\n')}`,
  ];
  if (errorLines.length > 0) {
    parts.push(`Key errors:\n${errorLines.join('\n')}`);
  }
  parts.push(`Tail:\n${tail.map((l) => l.slice(0, 120)).join('\n')}`);
  parts.push(`Use read_artifact or grep_artifact with "${artifactUri}" to inspect details.`);

  const combined = parts.join('\n');
  return combined.length > 1050 ? combined.slice(0, 1047) + '...' : combined;
}

/**
 * T2.7 源头指针化卸载（FR-MR-05 / 锁定策略 C1）：
 * 单次工具输出超过 2,500 tokens 或 120 行时，脱敏落盘 runs/<run_id>/artifacts/，
 * 上下文仅保留 <= 300 tokens 的摘要指针与关键错误行。
 */
export function maybeOffloadToolOutput(options: OffloadOptions): OffloadResult {
  const tokenThreshold = options.tokenThreshold ?? 2500;
  const lineThreshold = options.lineThreshold ?? 120;
  const sanitized = options.redactFn ? options.redactFn(options.rawOutput) : options.rawOutput;
  const lines = sanitized.split(/\r?\n/);
  const estTokens = estimateTokens(sanitized);

  if (estTokens <= tokenThreshold && lines.length <= lineThreshold) {
    return {
      wasOffloaded: false,
      inlineContent: sanitized,
    };
  }

  const safeTool = options.toolName.replace(/[^a-zA-Z0-9_-]/g, '_');
  const fileName = `${String(options.stepIndex).padStart(3, '0')}_${safeTool}.log`;
  const artifactsDir = path.join(options.runsDir, options.runId, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });

  const localPath = path.join(artifactsDir, fileName);
  fs.writeFileSync(localPath, sanitized, { encoding: 'utf8', mode: 0o600 });

  const artifactUri = `artifact://${options.runId}/${fileName}`;
  const previewSummary = buildCompactPreview(lines, artifactUri);

  const offloaded: OffloadedOutput = {
    artifactUri,
    localPath,
    totalLines: lines.length,
    totalBytes: Buffer.byteLength(sanitized, 'utf8'),
    previewSummary,
  };

  return {
    wasOffloaded: true,
    inlineContent: previewSummary,
    offloaded,
  };
}
