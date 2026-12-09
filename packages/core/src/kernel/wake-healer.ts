import type { OutboxDao } from '../db/index.js';

export interface WakeNotificationItem {
  id: string;
  source: string;
  urgency: 'P0' | 'P1' | 'P2' | 'P3';
  title: string;
  summary: string;
}

export interface DeliveredCardSummary {
  folded: boolean;
  count: number;
  title: string;
  markdown: string;
  items: WakeNotificationItem[];
}

export interface WakeHealReport {
  reconnectedChannels: string[];
  outboxDrained: number;
  edgePulledCount: number;
  lightPollTriggered: boolean;
  deliveredCards: DeliveredCardSummary[];
  abortedBySleep: boolean;
}

export interface WakeHealerHooks {
  outboxDao?: OutboxDao;
  ollamaEnabled?: boolean;
  probeAndReconnectChannels?: (timeoutMs: number) => Promise<string[]>;
  drainOutboxItem?: (payloadJson: string) => Promise<boolean>;
  pullEdgeBacklog?: () => Promise<WakeNotificationItem[]>;
  runLightPollCatchup?: (sinceMs: number) => Promise<WakeNotificationItem[]>;
  deliverNotificationCard?: (card: DeliveredCardSummary) => Promise<void>;
}

const URGENCY_RANK: Record<WakeNotificationItem['urgency'], number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};

export function foldOfflineNotifications(
  items: WakeNotificationItem[],
  foldThreshold = 5,
): DeliveredCardSummary[] {
  if (items.length === 0) return [];

  const sorted = [...items].sort((a, b) => URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency]);
  if (sorted.length <= foldThreshold) {
    return sorted.map((item) => ({
      folded: false,
      count: 1,
      title: `[${item.urgency}] ${item.title}`,
      markdown: `**${item.title}**（来源：${item.source}）\n\n${item.summary}`,
      items: [item],
    }));
  }

  const p0Count = sorted.filter((i) => i.urgency === 'P0').length;
  const lines = [
    `休眠/离线期间共追平 **${sorted.length}** 条动态（其中 P0 紧急 **${p0Count}** 条），已按紧急度置顶合并：`,
    '',
    ...sorted.map((item, idx) => `${idx + 1}. **[${item.urgency}]** \`${item.source}\` · ${item.title} — ${item.summary}`),
  ];

  return [
    {
      folded: true,
      count: sorted.length,
      title: `离线积压摘要（共 ${sorted.length} 条 · P0 ${p0Count} 条）`,
      markdown: lines.join('\n'),
      items: sorted,
    },
  ];
}

/**
 * FR-RES-02 Mac 休眠唤醒 4 步自愈仪式 & 离线生存模式：
 * - Step 1: 3s WS 渠道探活重连 + 排空 outbox_messages
 * - Step 2: 纯 HTTPS Pull + ACK 追平 CF D1 边缘积压
 * - Step 3: 休眠 >10min 触发轻轮询补漏
 * - Step 4: 单次待推通知 >5 条自动折叠为 1 张离线摘要汇总卡片（P0 置顶）
 * - 断网自动切 OFFLINE_SURVIVAL（IM 暂存 Outbox、启用 Ollama 时标记 [离线 L0]）
 */
export class WakeHealer {
  private offlineMode = false;
  private lastSyncAtMs = Date.now();
  private readonly foldThreshold = 5;

  constructor(private readonly hooks: WakeHealerHooks = {}) {}

  isOfflineMode(): boolean {
    return this.offlineMode;
  }

  getLocalChatRoutingHint(): { offline: boolean; useOllamaL0: boolean; badge?: string } {
    if (!this.offlineMode) {
      return { offline: false, useOllamaL0: false };
    }
    const useOllamaL0 = Boolean(this.hooks.ollamaEnabled);
    return {
      offline: true,
      useOllamaL0,
      ...(useOllamaL0 ? { badge: '[离线 L0]' } : {}),
    };
  }

  enqueueOrSendOutbound(payload: Record<string, unknown>, dedupKey?: string): { queued: boolean } {
    if (this.offlineMode && this.hooks.outboxDao) {
      this.hooks.outboxDao.enqueue({
        channel: 'channel_message',
        ...(dedupKey ? { dedupKey } : {}),
        payload,
      });
      return { queued: true };
    }
    return { queued: false };
  }

  async drainOutbox(): Promise<number> {
    if (!this.hooks.outboxDao || !this.hooks.drainOutboxItem) return 0;
    const due = this.hooks.outboxDao.listDue(Date.now(), 50);
    let drained = 0;
    for (const row of due) {
      try {
        const ok = await this.hooks.drainOutboxItem(row.payload_json);
        if (ok) {
          this.hooks.outboxDao.markSent(row.id);
          drained += 1;
        }
      } catch (err) {
        this.hooks.outboxDao.markRetryOrFailed(
          row.id,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    return drained;
  }

  async setNetworkOnline(online: boolean): Promise<{ offlineMode: boolean; outboxDrained: number }> {
    if (!online) {
      this.offlineMode = true;
      return { offlineMode: true, outboxDrained: 0 };
    }
    const wasOffline = this.offlineMode;
    this.offlineMode = false;
    const outboxDrained = wasOffline ? await this.drainOutbox() : 0;
    return { offlineMode: false, outboxDrained };
  }

  async runWakeHealingRitual(opts?: {
    sleepDurationMs?: number;
    abortSignal?: AbortSignal;
  }): Promise<WakeHealReport> {
    const sleepDurationMs = opts?.sleepDurationMs ?? 0;
    const signal = opts?.abortSignal;

    if (signal?.aborted) {
      return {
        reconnectedChannels: [],
        outboxDrained: 0,
        edgePulledCount: 0,
        lightPollTriggered: false,
        deliveredCards: [],
        abortedBySleep: true,
      };
    }

    // Step 1: 3s probe/reconnect WS channels + drain outbox
    const reconnectedChannels = (await this.hooks.probeAndReconnectChannels?.(3_000)) ?? [];
    const outboxDrained = await this.drainOutbox();

    if (signal?.aborted) {
      return {
        reconnectedChannels,
        outboxDrained,
        edgePulledCount: 0,
        lightPollTriggered: false,
        deliveredCards: [],
        abortedBySleep: true,
      };
    }

    // Step 2: Pull & ACK Cloudflare D1 edge backlog
    const pulledItems = (await this.hooks.pullEdgeBacklog?.()) ?? [];

    // Step 3: If sleep > 10min, run light OpenAPI poll catch-up (with 60s overlap)
    let lightPollTriggered = false;
    let polledItems: WakeNotificationItem[] = [];
    if (sleepDurationMs > 10 * 60_000 && this.hooks.runLightPollCatchup) {
      lightPollTriggered = true;
      polledItems = await this.hooks.runLightPollCatchup(Math.max(0, this.lastSyncAtMs - 60_000));
    }

    // Deduplicate combined items by id
    const seen = new Set<string>();
    const allItems: WakeNotificationItem[] = [];
    for (const item of [...pulledItems, ...polledItems]) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      allItems.push(item);
    }

    // Step 4: Fold >5 notifications into 1 summary digest card (P0 pinned on top)
    const deliveredCards = foldOfflineNotifications(allItems, this.foldThreshold);
    for (const card of deliveredCards) {
      await this.hooks.deliverNotificationCard?.(card);
    }

    this.lastSyncAtMs = Date.now();
    return {
      reconnectedChannels,
      outboxDrained,
      edgePulledCount: pulledItems.length,
      lightPollTriggered,
      deliveredCards,
      abortedBySleep: false,
    };
  }
}
