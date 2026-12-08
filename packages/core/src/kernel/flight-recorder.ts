import fs from 'node:fs';
import path from 'node:path';
import {
  FlightRecorderEntrySchema,
  type FlightRecorderEntry,
} from '@powerstation/shared';
import {
  defaultRedactString,
  getLogContext,
  redactUnknown,
  type RedactStringFn,
} from '../storage/logger.js';

const MAX_ENTRY_BYTES = 64 * 1024;

/**
 * ARCH-LOG-01 / FR-OBS-01 任务黑匣子飞行记录仪：
 * - 每个 TaskRun 独占 ~/.agent-hub/runs/<run_id>/flight-recorder.jsonl
 * - 写入前强制脱敏且单条超 64KB 自动截断保护
 */
export class FlightRecorder {
  private readonly runsDir: string;
  private redactStr: RedactStringFn;
  private readonly seqMap = new Map<string, number>();

  constructor(runsDir: string, redactStr: RedactStringFn = defaultRedactString) {
    this.runsDir = runsDir;
    this.redactStr = redactStr;
  }

  setRedactor(fn: RedactStringFn): void {
    this.redactStr = fn;
  }

  getFilePath(runId: string): string {
    return path.join(this.runsDir, runId, 'flight-recorder.jsonl');
  }

  record(input: {
    sessionId: string;
    runId: string;
    moduleId: string;
    kind: FlightRecorderEntry['kind'];
    summary: string;
    durationMs?: number;
    traceId?: string;
    data?: Record<string, unknown>;
  }): FlightRecorderEntry {
    const seq = this.seqMap.get(input.runId) ?? 0;
    this.seqMap.set(input.runId, seq + 1);

    const als = getLogContext();
    const entry: FlightRecorderEntry = {
      seq,
      tsMs: Date.now(),
      trace_id: input.traceId ?? als?.trace_id ?? `tr_${input.runId}`,
      session_id: input.sessionId,
      run_id: input.runId,
      module_id: input.moduleId,
      kind: input.kind,
      summary: this.redactStr(input.summary),
    };
    if (input.durationMs !== undefined) entry.durationMs = input.durationMs;
    if (input.data !== undefined) {
      entry.redactedData = redactUnknown(input.data, this.redactStr) as Record<string, unknown>;
    }

    FlightRecorderEntrySchema.parse(entry);

    let line = JSON.stringify(entry);
    if (Buffer.byteLength(line, 'utf8') > MAX_ENTRY_BYTES) {
      const truncated: FlightRecorderEntry = {
        ...entry,
        summary: entry.summary.slice(0, 1024) + ' [TRUNCATED_64KB]',
        redactedData: { truncated: true, originalBytes: Buffer.byteLength(line, 'utf8') },
      };
      line = JSON.stringify(truncated);
    }

    const filePath = this.getFilePath(input.runId);
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    fs.appendFileSync(filePath, line + '\n', { encoding: 'utf8', mode: 0o600 });
    return entry;
  }

  readEntries(runId: string): FlightRecorderEntry[] {
    const filePath = this.getFilePath(runId);
    if (!fs.existsSync(filePath)) return [];
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
    return lines.map((line) => FlightRecorderEntrySchema.parse(JSON.parse(line)));
  }
}
