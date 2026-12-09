import { HubError } from '@powerstation/shared';

const BLOCKED_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '0.0.0.0',
  '169.254.169.254',
]);

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface PlaywrightGuardCheckResult {
  allowed: boolean;
  reason?: string;
  authExpired?: boolean;
  reauthHint?: string;
}

/**
 * FR-WH-06 Playwright 可选补位插件只读安全守卫：
 * - 禁访 127.0.0.1 / ::1 / localhost / 169.254.169.254（防 SSRF）
 * - 只读模式硬拦非白名单 POST/PUT/PATCH/DELETE
 * - 15 步 / 45s 熔断
 * - 401/403 登录过期挂起并提示前往 Web 后台「一键唤起本机有头 Chrome 续登」
 */
export class PlaywrightReadonlyGuard {
  private steps = 0;
  private readonly startedAtMs: number;

  constructor(
    private readonly opts?: {
      maxSteps?: number;
      maxDurationMs?: number;
      allowedMutatingUrlPrefixes?: string[];
      nowFn?: () => number;
    },
  ) {
    this.startedAtMs = (opts?.nowFn ?? (() => Date.now()))();
  }

  checkRequest(urlString: string, method: string): PlaywrightGuardCheckResult {
    const now = (this.opts?.nowFn ?? (() => Date.now()))();
    const maxSteps = this.opts?.maxSteps ?? 15;
    const maxDurationMs = this.opts?.maxDurationMs ?? 45_000;

    this.steps += 1;
    if (this.steps > maxSteps) {
      return {
        allowed: false,
        reason: `CIRCUIT_BREAKER_STEPS: exceeded max ${maxSteps} browser steps`,
      };
    }
    if (now - this.startedAtMs > maxDurationMs) {
      return {
        allowed: false,
        reason: `CIRCUIT_BREAKER_TIMEOUT: exceeded max ${maxDurationMs}ms browser session`,
      };
    }

    let parsed: URL;
    try {
      parsed = new URL(urlString);
    } catch {
      return { allowed: false, reason: 'INVALID_URL' };
    }

    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (BLOCKED_HOSTS.has(host) || host.startsWith('127.') || host.startsWith('169.254.')) {
      return { allowed: false, reason: `SSRF_BLOCKED:${host}` };
    }

    const upperMethod = method.toUpperCase();
    if (MUTATING_METHODS.has(upperMethod)) {
      const allowedPrefixes = this.opts?.allowedMutatingUrlPrefixes ?? [];
      const isAllowlisted = allowedPrefixes.some((p) => urlString.startsWith(p));
      if (!isAllowlisted) {
        return {
          allowed: false,
          reason: `READONLY_MUTATION_BLOCKED:${upperMethod}`,
        };
      }
    }

    return { allowed: true };
  }

  checkResponseStatus(status: number): PlaywrightGuardCheckResult {
    if (status === 401 || status === 403) {
      return {
        allowed: false,
        authExpired: true,
        reason: `AUTH_EXPIRED_HTTP_${status}`,
        reauthHint:
          'Teambition 浏览器登录态已失效，请前往本地 Web 控制台「集成与配置」点击「一键唤起本机有头 Chrome 续登」。',
      };
    }
    return { allowed: true };
  }

  assertAllowed(urlString: string, method: string): void {
    const res = this.checkRequest(urlString, method);
    if (!res.allowed) {
      throw new HubError('SEC_POLICY_DENIED_TIER2', res.reason ?? 'Playwright request blocked', 403);
    }
  }
}
