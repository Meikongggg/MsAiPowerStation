import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DiagnosticsBundleManifestSchema,
  HubError,
  SHARED_VERSION,
  type DiagnosticsBundleManifest,
  type FlightRecorderEntry,
} from '@powerstation/shared';
import type { SqliteDb } from '../db/index.js';
import { SecretRedactor } from '../security/redactor.js';

const RAW_PRIVATE_KEY_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;

export interface ExportDiagnosticsOptions {
  outputRootDir: string;
  hubLogPath: string;
  runsDir: string;
  runIds?: string[];
  configSnapshots?: Record<string, string>;
  healthSnapshot?: Record<string, unknown>;
  safeModeActive?: boolean;
  offlineModeActive?: boolean;
  redactor?: SecretRedactor;
  /** Test hook: simulate an unredacted private key leak to verify hard-abort guard */
  skipSecondPassRedactionForTest?: boolean;
}

export interface ExportDiagnosticsResult {
  bundleDir: string;
  manifestPath: string;
  manifest: DiagnosticsBundleManifest;
}

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * FR-OBS-02 一键二次脱敏诊断包导出：
 * - 收集近 24h hub.log、指定 run_id 的 flight-recorder.jsonl、脱敏配置与健康快照
 * - 强制二次 SecretRedactor 脱敏；若二次扫描仍命中疑似私钥块直接硬中止导出
 */
export function exportDiagnosticsBundle(
  opts: ExportDiagnosticsOptions,
): ExportDiagnosticsResult {
  const redactor = opts.redactor ?? new SecretRedactor();
  const bundleId = `diag-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const bundleDir = path.join(opts.outputRootDir, bundleId);
  fs.mkdirSync(bundleDir, { recursive: true, mode: 0o700 });

  const rawFiles: Array<{ name: string; content: string }> = [];

  if (fs.existsSync(opts.hubLogPath)) {
    const rawLog = fs.readFileSync(opts.hubLogPath, 'utf8');
    // Keep tail up to 512KB
    rawFiles.push({ name: 'hub.log', content: rawLog.slice(-512 * 1024) });
  }

  const includedRunIds: string[] = [];
  for (const runId of opts.runIds ?? []) {
    const frPath = path.join(opts.runsDir, runId, 'flight-recorder.jsonl');
    if (fs.existsSync(frPath)) {
      includedRunIds.push(runId);
      rawFiles.push({
        name: `flight-recorder-${runId}.jsonl`,
        content: fs.readFileSync(frPath, 'utf8'),
      });
    }
  }

  for (const [cfgName, cfgContent] of Object.entries(opts.configSnapshots ?? {})) {
    rawFiles.push({ name: `config-${cfgName}`, content: cfgContent });
  }

  if (opts.healthSnapshot) {
    rawFiles.push({
      name: 'health-snapshot.json',
      content: JSON.stringify(opts.healthSnapshot, null, 2),
    });
  }

  const manifestFiles: DiagnosticsBundleManifest['files'] = [];
  for (const file of rawFiles) {
    const processed = opts.skipSecondPassRedactionForTest
      ? file.content
      : redactor.redactText(file.content).redacted;

    // Hard-abort guard: zero tolerance for unredacted private key blocks
    if (RAW_PRIVATE_KEY_RE.test(processed)) {
      fs.rmSync(bundleDir, { recursive: true, force: true });
      throw new HubError(
        'SEC_SANDBOX_VIOLATION',
        `Diagnostics bundle export aborted: detected unredacted private key block in "${file.name}"`,
        500,
      );
    }

    const outPath = path.join(bundleDir, file.name);
    fs.writeFileSync(outPath, processed, { encoding: 'utf8', mode: 0o600 });
    manifestFiles.push({
      name: file.name,
      sizeBytes: Buffer.byteLength(processed, 'utf8'),
      sha256: sha256Hex(processed),
    });
  }

  const manifest = DiagnosticsBundleManifestSchema.parse({
    bundleId,
    createdAtMs: Date.now(),
    hubVersion: SHARED_VERSION,
    safeModeActive: Boolean(opts.safeModeActive),
    offlineModeActive: Boolean(opts.offlineModeActive),
    includedRunIds,
    redactionApplied: true,
    files: manifestFiles,
  });

  const manifestPath = path.join(bundleDir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });

  return { bundleDir, manifestPath, manifest };
}

/**
 * FR-OBS-03 钉钉 `/diag [#id|last]` 零 LLM 成本速查摘要：
 * 直接读取目标任务 `flight-recorder.jsonl` 末尾状态与 `task_runs` 报错信息。
 */
export function formatQuickDiagSummary(params: {
  runsDir: string;
  db: SqliteDb;
  runId?: string;
}): string {
  const row = params.runId
    ? (params.db.prepare('SELECT * FROM task_runs WHERE run_id = ?').get(params.runId) as
        | {
            run_id: string;
            session_id: string;
            status: string;
            error_code: string | null;
            error_message: string | null;
          }
        | undefined)
    : (params.db
        .prepare('SELECT * FROM task_runs ORDER BY started_at_ms DESC LIMIT 1')
        .get() as
        | {
            run_id: string;
            session_id: string;
            status: string;
            error_code: string | null;
            error_message: string | null;
          }
        | undefined);

  if (!row) {
    return '暂无历史执行记录可供诊断。';
  }

  const frPath = path.join(params.runsDir, row.run_id, 'flight-recorder.jsonl');
  let lastEntry: FlightRecorderEntry | null = null;
  if (fs.existsSync(frPath)) {
    const lines = fs
      .readFileSync(frPath, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        lastEntry = JSON.parse(lines[i]!) as FlightRecorderEntry;
        break;
      } catch {
        // skip malformed line
      }
    }
  }

  const lines = [
    `### 🩺 快速诊断报告 (\`${row.run_id}\`)`,
    `- **会话**：\`${row.session_id}\` · **状态**：\`${row.status}\``,
    ...(row.error_code || row.error_message
      ? [`- **错误码**：\`${row.error_code ?? 'UNKNOWN'}\` — ${row.error_message ?? ''}`]
      : []),
    ...(lastEntry
      ? [
          `- **最后轨迹**：\`#${lastEntry.seq} ${lastEntry.kind}\` (${lastEntry.module_id}) — ${lastEntry.summary}`,
          `- **Trace ID**：\`${lastEntry.trace_id}\``,
        ]
      : ['- **黑匣子轨迹**：暂无记录']),
  ];
  return lines.join('\n');
}
