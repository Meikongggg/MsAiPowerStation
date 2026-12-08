import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CanonicalMessage } from '@powerstation/shared';
import { grepArtifactFile, readArtifactSlice } from './artifact-tools.js';
import { maybeCompactMessages } from './compactor.js';
import { estimateTokens, maybeOffloadToolOutput } from './offloader.js';

describe('T2.7 Source Offloading (2.5K/120 lines) & Fixed 50K Compaction', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msai-t27-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('offloads 1,500-line test log with FAIL lines to artifacts/ and supports read_artifact & grep_artifact', () => {
    const lines = Array.from({ length: 1500 }, (_, i) =>
      i === 420
        ? 'FAIL packages/core/auth.test.ts: expected 200 got 403'
        : i === 1100
          ? 'FAIL packages/core/db.test.ts: SQLITE_BUSY'
          : `PASS test case #${i + 1}`,
    );

    const res = maybeOffloadToolOutput({
      runsDir: tmpDir,
      runId: 'run_offload_1',
      stepIndex: 3,
      toolName: 'run_shell',
      rawOutput: lines.join('\n'),
    });

    expect(res.wasOffloaded).toBe(true);
    expect(res.offloaded?.artifactUri).toBe('artifact://run_offload_1/003_run_shell.log');
    expect(estimateTokens(res.inlineContent)).toBeLessThanOrEqual(300);
    expect(res.inlineContent).toContain('FAIL packages/core/auth.test.ts');

    const grep = grepArtifactFile(tmpDir, res.offloaded!.artifactUri, 'FAIL');
    expect(grep.matches).toHaveLength(2);
    expect(grep.matches[0]?.line).toBe(421);

    const slice = readArtifactSlice(tmpDir, res.offloaded!.artifactUri, 420, 3);
    expect(slice.content).toContain('421: FAIL packages/core/auth.test.ts');
  });

  it('triggers compaction at 50K high watermark, keeps tail 6 turns, and never splits tool_call/tool_result pairs', async () => {
    const messages: CanonicalMessage[] = [];
    const bigPad = 'x'.repeat(12_000); // ~3,000 tokens per turn
    for (let turn = 1; turn <= 18; turn++) {
      messages.push({
        msgId: `u_${turn}`,
        sessionId: 'chat:main',
        tainted: false,
        role: 'user',
        createdAtMs: turn * 10,
        blocks: [{ type: 'text', text: `Turn ${turn}: ${bigPad}` }],
      });
      messages.push({
        msgId: `a_${turn}`,
        sessionId: 'chat:main',
        tainted: false,
        role: 'assistant',
        createdAtMs: turn * 10 + 1,
        blocks: [
          {
            type: 'tool_call',
            callId: `c_${turn}`,
            toolName: 'read_file',
            argsJson: '{"path":"a.ts"}',
          },
        ],
      });
      messages.push({
        msgId: `t_${turn}`,
        sessionId: 'chat:main',
        tainted: false,
        role: 'tool',
        createdAtMs: turn * 10 + 2,
        blocks: [
          {
            type: 'tool_result',
            callId: `c_${turn}`,
            toolName: 'read_file',
            isError: false,
            content: `result ${turn}`,
          },
        ],
      });
    }

    const res = await maybeCompactMessages({
      messages,
      highWatermarkTokens: 50_000,
      keepTailTurns: 6,
      summarizeFn: async (older) => `Compacted ${older.length} messages`,
    });

    expect(res.compacted).toBe(true);
    expect(res.summaryChunk).toContain('Compacted');
    // Tail starts cleanly on a user turn (turn 13..18 = 6 turns = 18 messages)
    expect(res.keptMessages[0]?.role).toBe('user');
    expect(res.keptMessages.filter((m) => m.role === 'user')).toHaveLength(6);
    expect(res.keptMessages.length).toBe(18);
  });
});
