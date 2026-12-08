import { z } from 'zod';

export const ErrorCodeSchema = z.enum([
  'AUTH_UNAUTHORIZED',
  'AUTH_CSRF_INVALID',
  'AUTH_OWNER_MISMATCH',
  'CFG_VALIDATION_FAILED',
  'CFG_ETAG_CONFLICT',
  'CFG_KEYCHAIN_UNAVAILABLE',
  'WH_SIGNATURE_INVALID',
  'WH_PAYLOAD_TOO_LARGE',
  'WH_RATE_LIMITED',
  'WH_L1_DEGRADED',
  'DT_STREAM_DISCONNECTED',
  'DT_CARD_DELIVER_FAILED',
  'DT_CARD_RATE_LIMITED',
  'MR_CHANNEL_RATE_LIMITED',
  'MR_CHANNEL_TIMEOUT',
  'MR_BUDGET_EXCEEDED',
  'MR_IR_COMPILE_ERROR',
  'AR_TASK_CANCELLED',
  'AR_SESSION_BUSY',
  'AR_CLI_HANDOFF_FAILED',
  'AR_ARTIFACT_NOT_FOUND',
  'SEC_POLICY_DENIED_TIER2',
  'SEC_APPROVAL_REQUIRED',
  'SEC_APPROVAL_EXPIRED',
  'SEC_APPROVAL_CONFLICT',
  'SEC_SANDBOX_VIOLATION',
  'WT_LOCK_TIMEOUT',
  'WT_DIRTY_ORPHAN',
  'WT_MERGE_CONFLICT',
  'SKILL_CONFLICT_DETECTED',
  'SKILL_PRIVILEGE_ESCALATION',
  'SKILL_ROLLBACK_FAILED',
  'MOD_CIRCULAR_DEPENDENCY',
  'MOD_DUPLICATE_ID',
  'SYS_KILL_SWITCH_ACTIVE',
  'SYS_INTERNAL_ERROR',
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ApiErrorBodySchema = z.object({
  code: ErrorCodeSchema,
  message: z.string(),
  retryable: z.boolean().default(false),
  details: z.unknown().optional(),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBodySchema>;

export type ApiResponse<T> =
  | { ok: true; data: T; etag?: string; serverTimeMs: number }
  | { ok: false; error: ApiErrorBody; serverTimeMs: number };

export function createApiResponseSchema<T extends z.ZodTypeAny>(dataSchema: T) {
  return z.discriminatedUnion('ok', [
    z.object({
      ok: z.literal(true),
      data: dataSchema,
      etag: z.string().optional(),
      serverTimeMs: z.number().int(),
    }),
    z.object({
      ok: z.literal(false),
      error: ApiErrorBodySchema,
      serverTimeMs: z.number().int(),
    }),
  ]);
}

export class HubError extends Error {
  public readonly code: ErrorCode;
  public readonly httpStatus: number;
  public readonly retryable: boolean;
  public readonly details?: unknown;

  constructor(
    code: ErrorCode,
    message: string,
    httpStatus = 500,
    retryable = false,
    details?: unknown,
  ) {
    super(message);
    this.name = 'HubError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.retryable = retryable;
    if (details !== undefined) {
      this.details = details;
    }
  }

  toApiErrorBody(): ApiErrorBody {
    const body: ApiErrorBody = {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    };
    if (this.details !== undefined) {
      body.details = this.details;
    }
    return body;
  }
}

export function formatShortId(shortIdInt: number | null): string | null {
  return shortIdInt === null ? null : `#${shortIdInt}`;
}

export function parseShortId(shortId: string): number | null {
  const match = shortId.trim().match(/^#(\d+)$/);
  if (!match?.[1]) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}
