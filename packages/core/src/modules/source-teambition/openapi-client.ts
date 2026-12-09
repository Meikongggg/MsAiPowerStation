import crypto from 'node:crypto';
import { AGENT_HUB_SIGNATURE_SUFFIX, type TeambitionAntiLoopGuard } from './anti-loop.js';

export interface TeambitionOpenApiConfig {
  appId: string;
  appSecret: string;
  tenantId: string;
  operatorId: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  antiLoop?: TeambitionAntiLoopGuard;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

export function signHs256Jwt(
  payload: Record<string, unknown>,
  secret: string,
): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(JSON.stringify(payload));
  const data = `${header}.${body}`;
  const sig = crypto.createHmac('sha256', secret).update(data).digest();
  return `${data}.${base64UrlEncode(sig)}`;
}

class SimpleTokenBucket {
  private tokens: number;
  private lastRefillMs: number;

  constructor(
    private readonly capacity: number,
    private readonly refillPerSec: number,
    private readonly nowFn: () => number,
  ) {
    this.tokens = capacity;
    this.lastRefillMs = nowFn();
  }

  tryConsume(): boolean {
    const now = this.nowFn();
    const elapsedSec = Math.max(0, (now - this.lastRefillMs) / 1000);
    this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.refillPerSec);
    this.lastRefillMs = now;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }
}

/**
 * FR-WH-05 Teambition OpenAPI v3 幂等客户端（模式 A）：
 * - HS256 JWT（3600s 有效、提前 5min 自动重签）
 * - 统一注入 X-Tenant-Id / X-Tenant-Type: organization / X-Operator-Id，支持私有化 baseUrl
 * - 共享 TokenBucket(10, 5/s)、分页上限 maxPages=10、429/5xx 指数退避重试 3 次
 * - 写接口 10min 本地幂等写哈希防重复发评 + 自动附 `— 🤖 Agent Hub` 尾标
 * - 物理不暴露任何 DELETE /v3/task/* 方法
 */
export class TeambitionOpenApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly bucket: SimpleTokenBucket;
  private readonly idempotentWrites = new Map<string, { expiresAtMs: number; response: unknown }>();

  private cachedJwt: { token: string; expSec: number } | null = null;

  constructor(private readonly cfg: TeambitionOpenApiConfig) {
    this.baseUrl = (cfg.baseUrl ?? 'https://open.teambition.com/api').replace(/\/+$/, '');
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.nowFn = cfg.nowFn ?? (() => Date.now());
    this.sleepFn = cfg.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.bucket = new SimpleTokenBucket(10, 5, this.nowFn);
  }

  getAuthToken(): string {
    const nowSec = Math.floor(this.nowFn() / 1000);
    // Refresh 5 minutes (300s) before expiry
    if (this.cachedJwt && this.cachedJwt.expSec - nowSec > 300) {
      return this.cachedJwt.token;
    }
    const expSec = nowSec + 3600;
    const token = signHs256Jwt(
      { _appId: this.cfg.appId, iat: nowSec, exp: expSec },
      this.cfg.appSecret,
    );
    this.cachedJwt = { token, expSec };
    return token;
  }

  private async requestWithRetry<T>(
    method: 'GET' | 'POST' | 'PUT',
    apiPath: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const maxRetries = 3;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (!this.bucket.tryConsume()) {
        await this.sleepFn(200);
      }

      const headers: Record<string, string> = {
        authorization: `Bearer ${this.getAuthToken()}`,
        'x-tenant-id': this.cfg.tenantId,
        'x-tenant-type': 'organization',
        'x-operator-id': this.cfg.operatorId,
        'content-type': 'application/json',
      };

      const res = await this.fetchImpl(`${this.baseUrl}${apiPath}`, {
        method,
        headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });

      if (res.ok) {
        return (await res.json()) as T;
      }

      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
        await this.sleepFn(200 * Math.pow(2, attempt));
        continue;
      }

      lastError = new Error(`Teambition OpenAPI ${method} ${apiPath} failed with HTTP ${res.status}`);
      break;
    }

    throw lastError ?? new Error(`Teambition OpenAPI ${method} ${apiPath} failed`);
  }

  async listPaginated<T>(
    apiPath: string,
    maxPages = 10,
  ): Promise<{ items: T[]; truncated: boolean }> {
    const safeMaxPages = Math.max(1, Math.min(10, maxPages));
    const items: T[] = [];
    let pageToken: string | undefined;
    let truncated = false;

    for (let page = 0; page < safeMaxPages; page += 1) {
      const sep = apiPath.includes('?') ? '&' : '?';
      const url = pageToken
        ? `${apiPath}${sep}pageToken=${encodeURIComponent(pageToken)}`
        : apiPath;
      const res = await this.requestWithRetry<{ result?: T[]; nextPageToken?: string }>('GET', url);
      if (Array.isArray(res.result)) {
        items.push(...res.result);
      }
      if (!res.nextPageToken) {
        return { items, truncated: false };
      }
      pageToken = res.nextPageToken;
      if (page === safeMaxPages - 1) {
        truncated = true;
      }
    }

    return { items, truncated };
  }

  private async executeIdempotentWrite<T>(
    keyPayload: string,
    fn: () => Promise<T>,
  ): Promise<{ result: T; deduplicated: boolean }> {
    const now = this.nowFn();
    for (const [k, v] of this.idempotentWrites.entries()) {
      if (v.expiresAtMs <= now) this.idempotentWrites.delete(k);
    }

    const hash = crypto.createHash('sha256').update(keyPayload).digest('hex');
    const cached = this.idempotentWrites.get(hash);
    if (cached && cached.expiresAtMs > now) {
      return { result: cached.response as T, deduplicated: true };
    }

    const result = await fn();
    this.idempotentWrites.set(hash, {
      expiresAtMs: now + 10 * 60_000, // 10 min local idempotent window
      response: result,
    });
    return { result, deduplicated: false };
  }

  async addTaskComment(
    taskId: string,
    rawContent: string,
  ): Promise<{ result: unknown; deduplicated: boolean }> {
    const signedContent = rawContent.trim().endsWith(AGENT_HUB_SIGNATURE_SUFFIX)
      ? rawContent.trim()
      : `${rawContent.trim()}\n\n${AGENT_HUB_SIGNATURE_SUFFIX}`;

    return this.executeIdempotentWrite(`comment:${taskId}:${signedContent}`, async () => {
      this.cfg.antiLoop?.recordOutboundWrite(taskId, signedContent, this.nowFn());
      return this.requestWithRetry('POST', `/v3/task/${encodeURIComponent(taskId)}/comment`, {
        content: signedContent,
      });
    });
  }

  async updateTaskStatus(
    taskId: string,
    taskflowStatusId: string,
  ): Promise<{ result: unknown; deduplicated: boolean }> {
    return this.executeIdempotentWrite(`status:${taskId}:${taskflowStatusId}`, () =>
      this.requestWithRetry('PUT', `/v3/task/${encodeURIComponent(taskId)}/taskflowstatus`, {
        taskflowStatusId,
      }),
    );
  }
}
