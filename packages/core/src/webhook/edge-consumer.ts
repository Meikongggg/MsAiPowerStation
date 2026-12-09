import crypto from 'node:crypto';
import { EdgeWebhookEnvelopeSchema, type EdgeWebhookEnvelope } from '@powerstation/shared';
import type { RawEventsDao } from '../db/index.js';

export interface EdgePullOnceResult {
  pulled: number;
  inserted: number;
  skippedDuplicates: number;
  acked: number;
  failedPersist: number;
}

export interface EdgeWebhookConsumerOptions {
  edgeBaseUrl: string;
  relaySecret: string;
  rawEventsDao: RawEventsDao;
  batchSize?: number;
  activeIntervalMs?: number;
  idleIntervalMs?: number;
  fetchImpl?: typeof fetch;
  onEnvelope?: (envelope: EdgeWebhookEnvelope, eventId: string) => Promise<void> | void;
  onError?: (err: unknown) => void;
}

export function computeEnvelopeDedupKey(envelope: EdgeWebhookEnvelope): string {
  const deliveryHeader =
    envelope.headers['x-github-delivery'] ??
    envelope.headers['x-request-id'] ??
    envelope.headers['x-webhook-id'];
  if (deliveryHeader && deliveryHeader.trim().length > 0) {
    return `${envelope.source}:${deliveryHeader.trim()}`;
  }
  const bodyHash = crypto.createHash('sha256').update(envelope.rawBody).digest('hex').slice(0, 32);
  return `${envelope.source}:sha256:${bodyHash}`;
}

/**
 * FR-WH-01 休眠唤醒防重放窗校验：
 * 使用边缘 Worker 记录的 `envelope.receivedAtMs` 替代本机当前时间，
 * 确保 Mac 休眠期间积压的合法事件在唤醒追平时不被误判过期。
 */
export function isWithinReplayWindow(
  eventTimestampMs: number,
  envelopeReceivedAtMs: number,
  windowSec = 300,
): boolean {
  const diffMs = Math.abs(envelopeReceivedAtMs - eventTimestampMs);
  return diffMs <= windowSec * 1000;
}

function extractEventType(envelope: EdgeWebhookEnvelope): string {
  const headerType =
    envelope.headers['x-github-event'] ??
    envelope.headers['x-event-type'] ??
    envelope.headers['x-teambition-event'];
  if (headerType) return headerType;
  try {
    const parsed = JSON.parse(envelope.rawBody) as Record<string, unknown>;
    if (typeof parsed['event'] === 'string') return parsed['event'];
    if (typeof parsed['action'] === 'string') return parsed['action'];
  } catch {
    // non-json body
  }
  return 'webhook.event';
}

/**
 * FR-WH-01 本地纯 HTTPS Pull + ACK 消费者：
 * - 周期轮询（2s 活跃 / 5s 空闲退避）
 * - 先幂等写入 SQLite `raw_events` 再 ACK；落库失败绝不发 ACK
 */
export class EdgeWebhookConsumer {
  private readonly baseUrl: string;
  private readonly relaySecret: string;
  private readonly rawEventsDao: RawEventsDao;
  private readonly batchSize: number;
  private readonly activeIntervalMs: number;
  private readonly idleIntervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onEnvelope?: (envelope: EdgeWebhookEnvelope, eventId: string) => Promise<void> | void;
  private readonly onError?: (err: unknown) => void;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastPullAtMs: number | undefined;

  constructor(opts: EdgeWebhookConsumerOptions) {
    this.baseUrl = opts.edgeBaseUrl.replace(/\/+$/, '');
    this.relaySecret = opts.relaySecret;
    this.rawEventsDao = opts.rawEventsDao;
    this.batchSize = Math.max(1, Math.min(20, opts.batchSize ?? 20));
    this.activeIntervalMs = opts.activeIntervalMs ?? 2_000;
    this.idleIntervalMs = opts.idleIntervalMs ?? 5_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    if (opts.onEnvelope) this.onEnvelope = opts.onEnvelope;
    if (opts.onError) this.onError = opts.onError;
  }

  getLastPullAtMs(): number | undefined {
    return this.lastPullAtMs;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.scheduleNext(0);
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      void this.tick();
    }, delayMs);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    if (!this.running) return;
    try {
      const res = await this.pullOnce();
      const nextDelay = res.pulled > 0 ? this.activeIntervalMs : this.idleIntervalMs;
      this.scheduleNext(nextDelay);
    } catch (err) {
      this.onError?.(err);
      this.scheduleNext(this.idleIntervalMs);
    }
  }

  async pullOnce(): Promise<EdgePullOnceResult> {
    const pullRes = await this.fetchImpl(`${this.baseUrl}/internal/pull`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-relay-secret': this.relaySecret,
      },
      body: JSON.stringify({ limit: this.batchSize }),
    });

    if (!pullRes.ok) {
      throw new Error(`Edge pull failed with HTTP ${pullRes.status}`);
    }

    const body = (await pullRes.json()) as { ok: boolean; envelopes?: unknown[] };
    this.lastPullAtMs = Date.now();
    const rawList = Array.isArray(body.envelopes) ? body.envelopes : [];

    let inserted = 0;
    let skippedDuplicates = 0;
    let failedPersist = 0;
    const ackIds: string[] = [];

    for (const item of rawList) {
      const parsed = EdgeWebhookEnvelopeSchema.safeParse(item);
      if (!parsed.success) {
        failedPersist += 1;
        continue;
      }
      const env = parsed.data;
      const dedupKey = computeEnvelopeDedupKey(env);
      const eventId = `ev_${env.envelopeId}`;
      const eventType = extractEventType(env);

      try {
        const isNew = this.rawEventsDao.insertIdempotent({
          eventId,
          source: env.source,
          dedupKey,
          eventType,
          payloadJson: env.rawBody,
          pipelineStage: 'INGESTED',
          receivedAtMs: env.receivedAtMs,
        });
        ackIds.push(env.envelopeId);
        if (isNew) {
          inserted += 1;
          await this.onEnvelope?.(env, eventId);
        } else {
          skippedDuplicates += 1;
        }
      } catch (err) {
        // NEVER ACK when SQLite persistence fails
        failedPersist += 1;
        this.onError?.(err);
      }
    }

    let acked = 0;
    if (ackIds.length > 0) {
      const ackRes = await this.fetchImpl(`${this.baseUrl}/internal/ack`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-relay-secret': this.relaySecret,
        },
        body: JSON.stringify({ envelopeIds: ackIds }),
      });
      if (ackRes.ok) {
        const ackBody = (await ackRes.json()) as { ackedCount?: number };
        acked = ackBody.ackedCount ?? ackIds.length;
      }
    }

    return {
      pulled: rawList.length,
      inserted,
      skippedDuplicates,
      acked,
      failedPersist,
    };
  }
}
