import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import { HubError } from '@powerstation/shared';
import { atomicWriteFile } from '../storage/fs-ssot.js';

const PROXY_HEADERS = ['cf-connecting-ip', 'x-forwarded-for', 'cf-ray'] as const;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export class AdminAuthManager {
  public readonly bootstrapToken: string;
  public readonly requireSessionAuth: boolean;
  private readonly sessions = new Map<string, number>(); // cookieVal -> expiresAtMs
  private readonly adminPort: number;
  private readonly devPort: number;

  constructor(
    consoleTokenPath: string,
    adminPort = 4789,
    options: { requireSessionAuth?: boolean; devPort?: number } = {},
  ) {
    this.adminPort = adminPort;
    this.devPort = options.devPort ?? 5173;
    this.requireSessionAuth = options.requireSessionAuth ?? false;
    this.bootstrapToken = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(path.dirname(consoleTokenPath), { recursive: true, mode: 0o700 });
    atomicWriteFile(consoleTokenPath, this.bootstrapToken + '\n', { mode: 0o600 });
  }

  issueSessionCookie(ttlMs = 24 * 60 * 60 * 1000): string {
    const sid = crypto.randomBytes(24).toString('hex');
    this.sessions.set(sid, Date.now() + ttlMs);
    return sid;
  }

  isValidSession(sid: string | undefined): boolean {
    if (!sid) return false;
    const exp = this.sessions.get(sid);
    if (!exp) return false;
    if (Date.now() > exp) {
      this.sessions.delete(sid);
      return false;
    }
    return true;
  }

  isAllowedHost(hostHeader: string | undefined): boolean {
    if (!hostHeader) return true; // internal test request without Host
    const normalized = hostHeader.toLowerCase().trim();
    const allowed = new Set([
      `127.0.0.1:${this.adminPort}`,
      `localhost:${this.adminPort}`,
      `127.0.0.1:${this.devPort}`,
      `localhost:${this.devPort}`,
      '127.0.0.1',
      'localhost',
    ]);
    return allowed.has(normalized);
  }

  isAllowedOrigin(originHeader: string | undefined): boolean {
    if (!originHeader) return true;
    const normalized = originHeader.toLowerCase().trim();
    return (
      normalized === `http://127.0.0.1:${this.adminPort}` ||
      normalized === `http://localhost:${this.adminPort}` ||
      normalized === `http://127.0.0.1:${this.devPort}` ||
      normalized === `http://localhost:${this.devPort}` ||
      normalized === 'http://127.0.0.1' ||
      normalized === 'http://localhost'
    );
  }
}

export function createAdminSecurityMiddleware(auth: AdminAuthManager): MiddlewareHandler {
  return async (c, next) => {
    // 1. Reject any public proxy headers (CF-Connecting-IP / X-Forwarded-For / CF-Ray)
    for (const h of PROXY_HEADERS) {
      if (c.req.header(h)) {
        const err = new HubError(
          'AUTH_UNAUTHORIZED',
          `Public proxy header "${h}" is forbidden on local Admin port.`,
          403,
        );
        return c.json({ ok: false, error: err.toApiErrorBody(), serverTimeMs: Date.now() }, 403);
      }
    }

    // 2. Host whitelist (anti-DNS Rebinding)
    const host = c.req.header('host');
    if (!auth.isAllowedHost(host)) {
      const err = new HubError('AUTH_UNAUTHORIZED', `Disallowed Host header "${host}"`, 403);
      return c.json({ ok: false, error: err.toApiErrorBody(), serverTimeMs: Date.now() }, 403);
    }

    // 3. Mutating requests require allowed Origin + X-Hub-CSRF: 1
    if (MUTATING_METHODS.has(c.req.method.toUpperCase())) {
      const origin = c.req.header('origin');
      if (!auth.isAllowedOrigin(origin)) {
        const err = new HubError('AUTH_CSRF_INVALID', `Disallowed Origin "${origin}"`, 403);
        return c.json({ ok: false, error: err.toApiErrorBody(), serverTimeMs: Date.now() }, 403);
      }
      if (c.req.header('x-hub-csrf') !== '1') {
        const err = new HubError('AUTH_CSRF_INVALID', 'Missing required X-Hub-CSRF: 1 header', 403);
        return c.json({ ok: false, error: err.toApiErrorBody(), serverTimeMs: Date.now() }, 403);
      }
    }

    // 4. Optional session cookie / Bearer auth when strict mode is enabled
    if (auth.requireSessionAuth && c.req.path.startsWith('/api/admin/v1/')) {
      const cookieSid = getCookie(c, 'hub_session');
      const authHeader = c.req.header('authorization');
      const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;
      const valid = auth.isValidSession(cookieSid) || bearer === auth.bootstrapToken;
      if (!valid) {
        const err = new HubError('AUTH_UNAUTHORIZED', 'Missing or expired local Admin session', 401);
        return c.json({ ok: false, error: err.toApiErrorBody(), serverTimeMs: Date.now() }, 401);
      }
    }

    await next();
  };
}
