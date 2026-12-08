import type { ApiResponse } from '@powerstation/shared';

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  ifMatch?: string;
}

/**
 * 统一 Admin REST Client（FR-UI-01/02）：
 * - 写请求自动携带 X-Hub-CSRF: 1 与 Same-Origin Cookie
 * - 配置写操作支持 If-Match ETag 乐观锁
 */
export async function apiRequest<T>(
  path: string,
  options: RequestOptions = {},
): Promise<{ data: T; etag?: string; serverTimeMs: number }> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (method !== 'GET') {
    headers['X-Hub-CSRF'] = '1';
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options.ifMatch) {
    headers['If-Match'] = options.ifMatch;
  }

  const init: RequestInit = {
    method,
    credentials: 'same-origin',
    headers,
  };
  if (options.body !== undefined) {
    init.body = JSON.stringify(options.body);
  }

  const resp = await fetch(`/api/admin/v1${path}`, init);
  const parsed = (await resp.json()) as ApiResponse<T>;

  if (!parsed.ok) {
    const err = new Error(parsed.error.message) as Error & {
      code?: string;
      status?: number;
      details?: unknown;
    };
    err.code = parsed.error.code;
    err.status = resp.status;
    err.details = parsed.error.details;
    throw err;
  }

  return {
    data: parsed.data,
    serverTimeMs: parsed.serverTimeMs,
    ...(parsed.etag !== undefined ? { etag: parsed.etag } : {}),
  };
}
