import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openHubDatabase, OutboxDao, runMigrations } from '../db/index.js';
import {
  WakeHealer,
  type DeliveredCardSummary,
  type WakeNotificationItem,
} from './wake-healer.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T3.10 Mac wake 4-step self-healing ritual & offline survival mode', () => {
  it('folds 12 offline backlog events into 1 P0-first summary digest card and runs light poll when sleep >10min', async () => {
    const delivered: DeliveredCardSummary[] = [];
    const backlog: WakeNotificationItem[] = Array.from({ length: 12 }, (_, idx) => ({
      id: `ev-${idx + 1}`,
      source: idx % 2 === 0 ? 'github' : 'teambition',
      urgency: idx === 7 ? 'P0' : 'P2',
      title: idx === 7 ? '生产支付接口 500 告警' : `常规动态 #${idx + 1}`,
      summary: `摘要 ${idx + 1}`,
    }));

    const healer = new WakeHealer({
      probeAndReconnectChannels: async () => ['channel-dingtalk'],
      pullEdgeBacklog: async () => backlog,
      runLightPollCatchup: async () => [backlog[0]!], // duplicate id must be deduplicated
      deliverNotificationCard: async (card) => {
        delivered.push(card);
      },
    });

    const report = await healer.runWakeHealingRitual({ sleepDurationMs: 2 * 3600_000 });
    expect(report.reconnectedChannels).toEqual(['channel-dingtalk']);
    expect(report.edgePulledCount).toBe(12);
    expect(report.lightPollTriggered).toBe(true);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.folded).toBe(true);
    expect(delivered[0]?.count).toBe(12);
    // P0 item must be pinned first
    expect(delivered[0]?.items[0]?.urgency).toBe('P0');
    expect(delivered[0]?.items[0]?.id).toBe('ev-8');
  });

  it('switches to OFFLINE_SURVIVAL mode, queues outbound IM to Outbox, hints [离线 L0], and drains on reconnect', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-wake-offline-'));
    tempDirs.push(dir);
    const db = openHubDatabase(path.join(dir, 'hub.db'));
    runMigrations(db);
    const outboxDao = new OutboxDao(db);

    const flushedPayloads: string[] = [];
    const healer = new WakeHealer({
      outboxDao,
      ollamaEnabled: true,
      drainOutboxItem: async (payloadJson) => {
        flushedPayloads.push(payloadJson);
        return true;
      },
    });

    await healer.setNetworkOnline(false);
    expect(healer.isOfflineMode()).toBe(true);
    expect(healer.getLocalChatRoutingHint()).toEqual({
      offline: true,
      useOllamaL0: true,
      badge: '[离线 L0]',
    });

    // Outbound notifications queue to SQLite outbox_messages while offline
    const q1 = healer.enqueueOrSendOutbound({ text: '离线通知 1' }, 'k-1');
    const q2 = healer.enqueueOrSendOutbound({ text: '离线通知 2' }, 'k-2');
    expect(q1.queued).toBe(true);
    expect(q2.queued).toBe(true);
    expect(outboxDao.listDue(Date.now(), 10)).toHaveLength(2);

    // Coming back online automatically drains outbox
    const onlineRes = await healer.setNetworkOnline(true);
    expect(onlineRes.offlineMode).toBe(false);
    expect(onlineRes.outboxDrained).toBe(2);
    expect(flushedPayloads).toHaveLength(2);
    expect(outboxDao.listDue(Date.now(), 10)).toHaveLength(0);

    db.close();
  });
});
