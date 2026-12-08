import { z } from 'zod';

/** AsyncLocalStorage 全链路四元组上下文（ARCH-LOG-01） */
export const LogContextTupleSchema = z.object({
  trace_id: z.string().min(1),
  session_id: z.string().min(1).optional(),
  run_id: z.string().min(1).optional(),
  module_id: z.string().min(1),
  short_id: z.string().optional(),
});
export type LogContextTuple = z.infer<typeof LogContextTupleSchema>;

/** 任务飞行记录仪单条记录（~/.agent-hub/runs/<run_id>/flight-recorder.jsonl） */
export const FlightRecorderEntrySchema = z.object({
  seq: z.number().int().nonnegative(),
  tsMs: z.number().int(),
  trace_id: z.string().min(1),
  session_id: z.string().min(1),
  run_id: z.string().min(1),
  module_id: z.string().min(1),
  kind: z.enum([
    'lifecycle',
    'route_decision',
    'model_call',
    'cache_metric',
    'tool_exec',
    'policy_eval',
    'approval',
    'handoff',
    'channel_io',
    'error',
  ]),
  durationMs: z.number().int().nonnegative().optional(),
  summary: z.string(),
  redactedData: z.record(z.string(), z.unknown()).optional(),
});
export type FlightRecorderEntry = z.infer<typeof FlightRecorderEntrySchema>;

/** 一键脱敏诊断包清单（hub doctor / Web 后台导出） */
export const DiagnosticsBundleManifestSchema = z.object({
  bundleId: z.string().min(1),
  createdAtMs: z.number().int(),
  hubVersion: z.string(),
  safeModeActive: z.boolean(),
  offlineModeActive: z.boolean(),
  includedRunIds: z.array(z.string()),
  redactionApplied: z.literal(true),
  files: z.array(
    z.object({
      name: z.string(),
      sizeBytes: z.number().int().nonnegative(),
      sha256: z.string().length(64),
    }),
  ),
});
export type DiagnosticsBundleManifest = z.infer<typeof DiagnosticsBundleManifestSchema>;
