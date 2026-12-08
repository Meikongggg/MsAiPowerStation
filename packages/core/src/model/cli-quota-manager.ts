import type {
  CliQuotaDao,
  CliQuotaProvider,
  CliQuotaSnapshotRow,
  CliQuotaWindowType,
} from '../db/dao/cli-quota.js';

export interface ParsedCliStatusProbe {
  quotaPct?: number;
  windowResetAtMs?: number;
}

export interface CliProviderQuotaView {
  provider: CliQuotaProvider;
  primaryWindow: CliQuotaWindowType;
  usedRequests: number;
  estimatedTokens: number;
  quotaPct: number | null;
  coolingDown: boolean;
  cooldownUntilMs: number | null;
  lastProbeAtMs: number | null;
}

const DEFAULT_COOLDOWN_STEPS_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000] as const;

export function getPrimaryWindow(provider: CliQuotaProvider): CliQuotaWindowType {
  return provider === 'codex_cli' ? '5h_rolling' : 'daily';
}

/**
 * 容错解析 CLI `/status` 输出中的剩余/已用百分比；解析失败返回空对象，绝不抛异常阻断主流程（FR-MR-06）。
 */
export function parseCliStatusText(rawText: string): ParsedCliStatusProbe {
  const result: ParsedCliStatusProbe = {};
  const pctMatch = rawText.match(/(\d{1,3}(?:\.\d+)?)\s*%/);
  if (pctMatch?.[1]) {
    const val = Number.parseFloat(pctMatch[1]);
    if (Number.isFinite(val) && val >= 0 && val <= 100) {
      result.quotaPct = val;
    }
  }
  return result;
}

/**
 * T2.1 双 Pro CLI 订阅额度与 429 冷却管理器（FR-MR-06）
 */
export class CliQuotaManager {
  private readonly consecutive429s = new Map<CliQuotaProvider, number>();

  constructor(private readonly dao: CliQuotaDao) {}

  isCoolingDown(provider: CliQuotaProvider, nowMs = Date.now()): boolean {
    const primary = getPrimaryWindow(provider);
    const snap = this.dao.getSnapshot(provider, primary);
    if (!snap?.cooldown_until_ms) return false;
    if (nowMs >= snap.cooldown_until_ms) {
      this.dao.upsertSnapshot({
        provider,
        windowType: primary,
        cooldownUntilMs: null,
        lastProbeAtMs: nowMs,
      });
      this.dao.recordEvent({
        provider,
        eventType: 'COOLDOWN_END',
        detail: 'Cooldown expired automatically',
        tsMs: nowMs,
      });
      this.consecutive429s.set(provider, 0);
      return false;
    }
    return true;
  }

  getCooldownUntilMs(provider: CliQuotaProvider, nowMs = Date.now()): number | null {
    if (!this.isCoolingDown(provider, nowMs)) return null;
    const snap = this.dao.getSnapshot(provider, getPrimaryWindow(provider));
    return snap?.cooldown_until_ms ?? null;
  }

  recordRequest(provider: CliQuotaProvider, estimatedTokens = 0, nowMs = Date.now()): void {
    const primary = getPrimaryWindow(provider);
    this.dao.incrementUsage(provider, primary, estimatedTokens, nowMs);
    if (provider === 'codex_cli') {
      this.dao.incrementUsage(provider, 'weekly', estimatedTokens, nowMs);
    }
    this.consecutive429s.set(provider, 0);
  }

  markRateLimited(
    provider: CliQuotaProvider,
    options: { retryAfterMs?: number; detail?: string; nowMs?: number } = {},
  ): number {
    const now = options.nowMs ?? Date.now();
    const count = (this.consecutive429s.get(provider) ?? 0) + 1;
    this.consecutive429s.set(provider, count);

    const stepIdx = Math.min(count - 1, DEFAULT_COOLDOWN_STEPS_MS.length - 1);
    const fallbackMs = DEFAULT_COOLDOWN_STEPS_MS[stepIdx] ?? DEFAULT_COOLDOWN_STEPS_MS[0];
    const cooldownMs =
      options.retryAfterMs && options.retryAfterMs > 0 ? options.retryAfterMs : fallbackMs;
    const cooldownUntilMs = now + cooldownMs;

    const primary = getPrimaryWindow(provider);
    this.dao.upsertSnapshot({
      provider,
      windowType: primary,
      cooldownUntilMs,
      lastProbeAtMs: now,
    });
    this.dao.recordEvent({
      provider,
      eventType: 'RATE_LIMIT_429',
      detail: options.detail ?? `Rate limited (consecutive=${count})`,
      tsMs: now,
    });
    this.dao.recordEvent({
      provider,
      eventType: 'COOLDOWN_START',
      detail: `Cooling down for ${Math.round(cooldownMs / 1000)}s`,
      tsMs: now,
    });
    return cooldownUntilMs;
  }

  recordFailover(from: CliQuotaProvider, toPeer: string, detail?: string, nowMs = Date.now()): void {
    this.dao.recordEvent({
      provider: from,
      eventType: 'FAILOVER_TO_PEER',
      peerProvider: toPeer,
      detail: detail ?? `Switched from ${from} to ${toPeer}`,
      tsMs: nowMs,
    });
  }

  updateFromStatusProbe(
    provider: CliQuotaProvider,
    rawStatusText: string,
    nowMs = Date.now(),
  ): { ok: boolean; parsed: ParsedCliStatusProbe } {
    const primary = getPrimaryWindow(provider);
    const parsed = parseCliStatusText(rawStatusText);
    const hasParsed = parsed.quotaPct !== undefined || parsed.windowResetAtMs !== undefined;

    this.dao.upsertSnapshot({
      provider,
      windowType: primary,
      ...(parsed.quotaPct !== undefined ? { quotaPct: parsed.quotaPct } : {}),
      ...(parsed.windowResetAtMs !== undefined ? { windowResetAtMs: parsed.windowResetAtMs } : {}),
      rawStatusText: rawStatusText.slice(0, 2000),
      lastProbeAtMs: nowMs,
    });

    if (!hasParsed) {
      this.dao.recordEvent({
        provider,
        eventType: 'PROBE_FAILED',
        detail: 'Unable to parse /status quota percentage; degraded to local counters',
        tsMs: nowMs,
      });
    }
    return { ok: hasParsed, parsed };
  }

  getProviderView(provider: CliQuotaProvider, nowMs = Date.now()): CliProviderQuotaView {
    const primary = getPrimaryWindow(provider);
    const coolingDown = this.isCoolingDown(provider, nowMs);
    const snap: CliQuotaSnapshotRow | undefined = this.dao.getSnapshot(provider, primary);
    return {
      provider,
      primaryWindow: primary,
      usedRequests: snap?.used_requests ?? 0,
      estimatedTokens: snap?.estimated_tokens ?? 0,
      quotaPct: snap?.quota_pct ?? null,
      coolingDown,
      cooldownUntilMs: coolingDown ? (snap?.cooldown_until_ms ?? null) : null,
      lastProbeAtMs: snap?.last_probe_at_ms ?? null,
    };
  }
}
