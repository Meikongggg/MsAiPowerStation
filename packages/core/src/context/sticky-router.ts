import type { ModelChannel, ModelTier } from '@powerstation/shared';

export interface StickyBinding {
  channel: ModelChannel;
  modelId: string;
  tier: ModelTier;
  expiresAtMs: number;
}

/**
 * 5~10 分钟 Sticky Routing（FR-MR-04）：
 * 在 Prompt Cache 热窗内无 429 或升级需求时，优先粘滞同一模型通道以吃满缓存折扣。
 */
export class StickyRoutingCache {
  private readonly bindings = new Map<string, StickyBinding>();
  private readonly ttlMs: number;

  constructor(ttlMs = 8 * 60_000) {
    this.ttlMs = ttlMs;
  }

  getSticky(sessionId: string, tier: ModelTier, nowMs = Date.now()): StickyBinding | undefined {
    const entry = this.bindings.get(sessionId);
    if (!entry) return undefined;
    if (nowMs >= entry.expiresAtMs) {
      this.bindings.delete(sessionId);
      return undefined;
    }
    if (entry.tier !== tier) return undefined;
    return entry;
  }

  pin(sessionId: string, channel: ModelChannel, modelId: string, tier: ModelTier, nowMs = Date.now()): void {
    this.bindings.set(sessionId, {
      channel,
      modelId,
      tier,
      expiresAtMs: nowMs + this.ttlMs,
    });
  }

  invalidate(sessionId: string): void {
    this.bindings.delete(sessionId);
  }
}
