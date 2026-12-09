import { EdgeWebhookEnvelopeSchema, type EdgeWebhookEnvelope } from '@powerstation/shared';

export interface D1RunResult {
  success: boolean;
  meta?: {
    changes?: number;
  };
}

export interface D1AllResult<T = Record<string, unknown>> {
  success: boolean;
  results: T[];
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  run(): Promise<D1RunResult>;
  all<T = Record<string, unknown>>(): Promise<D1AllResult<T>>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
}

interface BufferRow {
  envelope_id: string;
  source: string;
  received_at_ms: number;
  headers_json: string;
  raw_body: string;
  remote_ip: string | null;
  path_token_verified: number;
}

export class D1EdgeBufferStore {
  constructor(private readonly db: D1DatabaseLike) {}

  async enqueue(envelope: EdgeWebhookEnvelope): Promise<void> {
    const validated = EdgeWebhookEnvelopeSchema.parse(envelope);
    await this.db
      .prepare(
        `INSERT INTO edge_webhook_buffer
          (envelope_id, source, received_at_ms, headers_json, raw_body, remote_ip, path_token_verified, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        validated.envelopeId,
        validated.source,
        validated.receivedAtMs,
        JSON.stringify(validated.headers),
        validated.rawBody,
        validated.remoteIp ?? null,
        validated.pathTokenVerified ? 1 : 0,
        Date.now(),
      )
      .run();
  }

  async pullBatch(limit = 20): Promise<EdgeWebhookEnvelope[]> {
    const clamped = Math.max(1, Math.min(20, Math.floor(limit)));
    const res = await this.db
      .prepare(
        `SELECT envelope_id, source, received_at_ms, headers_json, raw_body, remote_ip, path_token_verified
         FROM edge_webhook_buffer
         ORDER BY received_at_ms ASC, created_at_ms ASC
         LIMIT ?`,
      )
      .bind(clamped)
      .all<BufferRow>();

    const envelopes: EdgeWebhookEnvelope[] = [];
    for (const row of res.results) {
      let headers: Record<string, string> = {};
      try {
        const parsed = JSON.parse(row.headers_json) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          headers = parsed as Record<string, string>;
        }
      } catch {
        headers = {};
      }
      envelopes.push(
        EdgeWebhookEnvelopeSchema.parse({
          envelopeId: row.envelope_id,
          source: row.source,
          receivedAtMs: row.received_at_ms,
          headers,
          rawBody: row.raw_body,
          ...(row.remote_ip ? { remoteIp: row.remote_ip } : {}),
          pathTokenVerified: row.path_token_verified === 1,
        }),
      );
    }
    return envelopes;
  }

  async ackBatch(envelopeIds: string[]): Promise<number> {
    const uniqueIds = Array.from(new Set(envelopeIds.filter((id) => id.trim().length > 0)));
    if (uniqueIds.length === 0) return 0;

    const placeholders = uniqueIds.map(() => '?').join(', ');
    const res = await this.db
      .prepare(`DELETE FROM edge_webhook_buffer WHERE envelope_id IN (${placeholders})`)
      .bind(...uniqueIds)
      .run();
    return res.meta?.changes ?? 0;
  }
}

/**
 * 内存版 D1 Mock（用于本地 Vitest 单测验证 FIFO 入队、Pull 与幂等 ACK）。
 */
export class InMemoryD1Database implements D1DatabaseLike {
  private readonly rows = new Map<string, BufferRow & { created_at_ms: number }>();

  get size(): number {
    return this.rows.size;
  }

  prepare(query: string): D1PreparedStatementLike {
    let bound: unknown[] = [];
    const normalized = query.trim().toUpperCase();

    const stmt: D1PreparedStatementLike = {
      bind: (...values: unknown[]) => {
        bound = values;
        return stmt;
      },
      run: async () => {
        if (normalized.startsWith('INSERT INTO EDGE_WEBHOOK_BUFFER')) {
          const [
            envelopeId,
            source,
            receivedAtMs,
            headersJson,
            rawBody,
            remoteIp,
            pathTokenVerified,
            createdAtMs,
          ] = bound;
          const id = String(envelopeId);
          this.rows.set(id, {
            envelope_id: id,
            source: String(source),
            received_at_ms: Number(receivedAtMs),
            headers_json: String(headersJson),
            raw_body: String(rawBody),
            remote_ip: remoteIp === null || remoteIp === undefined ? null : String(remoteIp),
            path_token_verified: Number(pathTokenVerified),
            created_at_ms: Number(createdAtMs),
          });
          return { success: true, meta: { changes: 1 } };
        }

        if (normalized.startsWith('DELETE FROM EDGE_WEBHOOK_BUFFER')) {
          let changes = 0;
          for (const id of bound) {
            if (this.rows.delete(String(id))) {
              changes += 1;
            }
          }
          return { success: true, meta: { changes } };
        }

        return { success: true, meta: { changes: 0 } };
      },
      all: async <T = Record<string, unknown>>() => {
        if (normalized.startsWith('SELECT')) {
          const limit = Number(bound[0] ?? 20);
          const sorted = Array.from(this.rows.values()).sort(
            (a, b) => a.received_at_ms - b.received_at_ms || a.created_at_ms - b.created_at_ms,
          );
          return {
            success: true,
            results: sorted.slice(0, limit) as unknown as T[],
          };
        }
        return { success: true, results: [] };
      },
    };

    return stmt;
  }
}
