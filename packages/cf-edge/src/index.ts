import { SHARED_VERSION, type EdgeWebhookEnvelope } from '@powerstation/shared';
import { z } from 'zod';
import { D1EdgeBufferStore, type D1DatabaseLike } from './d1-store.js';

export const CF_EDGE_VERSION = SHARED_VERSION;
export const MAX_WEBHOOK_BODY_BYTES = 1_048_576; // 1MB hard limit (FR-WH-01)
export const MAX_PULL_BATCH_SIZE = 20;

export interface EdgeWorkerEnv {
  EDGE_BUFFER_DB: D1DatabaseLike;
  RELAY_SECRET: string;
  /** JSON map of `{ "<source>": "<pathToken>" }` */
  WEBHOOK_PATH_TOKENS?: string;
  /** Optional fallback path token when per-source map is not provided */
  DEFAULT_PATH_TOKEN?: string;
}

const PullRequestSchema = z.object({
  limit: z.number().int().min(1).max(MAX_PULL_BATCH_SIZE).optional(),
});

const AckRequestSchema = z.object({
  envelopeIds: z.array(z.string().min(1)).max(100),
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function timingSafeEqualString(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i += 1) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

function resolveExpectedPathToken(env: EdgeWorkerEnv, source: string): string | null {
  if (env.WEBHOOK_PATH_TOKENS) {
    try {
      const parsed = JSON.parse(env.WEBHOOK_PATH_TOKENS) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const specific = record[source];
        if (typeof specific === 'string' && specific.length > 0) {
          return specific;
        }
      }
    } catch {
      // ignore malformed JSON and fall through
    }
  }
  if (env.DEFAULT_PATH_TOKEN && env.DEFAULT_PATH_TOKEN.length > 0) {
    return env.DEFAULT_PATH_TOKEN;
  }
  return null;
}

function verifyRelaySecret(request: Request, env: EdgeWorkerEnv): boolean {
  const provided = request.headers.get('x-relay-secret') ?? '';
  if (!env.RELAY_SECRET || !provided) return false;
  return timingSafeEqualString(provided, env.RELAY_SECRET);
}

function collectSafeHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    // Strip Cloudflare internal relay header if ever echoed
    if (lower === 'x-relay-secret') return;
    result[lower] = value;
  });
  return result;
}

async function handleIngest(
  request: Request,
  env: EdgeWorkerEnv,
  source: string,
  pathToken: string,
): Promise<Response> {
  const expectedToken = resolveExpectedPathToken(env, source);
  if (!expectedToken || !timingSafeEqualString(pathToken, expectedToken)) {
    return jsonResponse({ ok: false, error: 'INVALID_PATH_TOKEN' }, 401);
  }

  const contentLengthRaw = request.headers.get('content-length');
  if (contentLengthRaw !== null) {
    const declared = Number(contentLengthRaw);
    if (Number.isFinite(declared) && declared > MAX_WEBHOOK_BODY_BYTES) {
      return jsonResponse({ ok: false, error: 'PAYLOAD_TOO_LARGE' }, 413);
    }
  }

  const rawBuffer = await request.arrayBuffer();
  if (rawBuffer.byteLength > MAX_WEBHOOK_BODY_BYTES) {
    return jsonResponse({ ok: false, error: 'PAYLOAD_TOO_LARGE' }, 413);
  }

  const rawBody = new TextDecoder().decode(rawBuffer);
  const receivedAtMs = Date.now();
  const envelopeId = crypto.randomUUID();
  const remoteIp =
    request.headers.get('cf-connecting-ip') ?? request.headers.get('x-forwarded-for') ?? undefined;

  const envelope: EdgeWebhookEnvelope = {
    envelopeId,
    source,
    receivedAtMs,
    headers: collectSafeHeaders(request.headers),
    rawBody,
    ...(remoteIp ? { remoteIp } : {}),
    pathTokenVerified: true,
  };

  const store = new D1EdgeBufferStore(env.EDGE_BUFFER_DB);
  await store.enqueue(envelope);

  return jsonResponse({ ok: true, envelopeId, receivedAtMs }, 202);
}

async function handlePull(request: Request, env: EdgeWorkerEnv): Promise<Response> {
  if (!verifyRelaySecret(request, env)) {
    return jsonResponse({ ok: false, error: 'UNAUTHORIZED' }, 401);
  }

  let limit = MAX_PULL_BATCH_SIZE;
  const text = await request.text();
  if (text.trim().length > 0) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text);
    } catch {
      return jsonResponse({ ok: false, error: 'INVALID_JSON' }, 400);
    }
    const parsed = PullRequestSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return jsonResponse({ ok: false, error: 'INVALID_PULL_REQUEST' }, 400);
    }
    if (parsed.data.limit !== undefined) {
      limit = parsed.data.limit;
    }
  }

  const store = new D1EdgeBufferStore(env.EDGE_BUFFER_DB);
  const envelopes = await store.pullBatch(limit);
  return jsonResponse({ ok: true, envelopes }, 200);
}

async function handleAck(request: Request, env: EdgeWorkerEnv): Promise<Response> {
  if (!verifyRelaySecret(request, env)) {
    return jsonResponse({ ok: false, error: 'UNAUTHORIZED' }, 401);
  }

  let parsedJson: unknown;
  try {
    parsedJson = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: 'INVALID_JSON' }, 400);
  }

  const parsed = AckRequestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return jsonResponse({ ok: false, error: 'INVALID_ACK_REQUEST' }, 400);
  }

  const store = new D1EdgeBufferStore(env.EDGE_BUFFER_DB);
  const ackedCount = await store.ackBatch(parsed.data.envelopeIds);
  return jsonResponse({ ok: true, ackedCount }, 200);
}

export async function handleEdgeRequest(request: Request, env: EdgeWorkerEnv): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ ok: false, error: 'NOT_FOUND' }, 404);
  }

  const url = new URL(request.url);
  const pathname = url.pathname;

  if (pathname === '/internal/pull') {
    return handlePull(request, env);
  }
  if (pathname === '/internal/ack') {
    return handleAck(request, env);
  }

  const hookMatch = /^\/hooks\/([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+)$/.exec(pathname);
  if (hookMatch) {
    const source = hookMatch[1]!;
    const pathToken = hookMatch[2]!;
    return handleIngest(request, env, source, pathToken);
  }

  return jsonResponse({ ok: false, error: 'NOT_FOUND' }, 404);
}

export default {
  fetch(request: Request, env: EdgeWorkerEnv): Promise<Response> {
    return handleEdgeRequest(request, env);
  },
};

export { D1EdgeBufferStore, InMemoryD1Database } from './d1-store.js';
export type { D1DatabaseLike } from './d1-store.js';
