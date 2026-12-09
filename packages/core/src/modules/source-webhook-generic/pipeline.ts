import crypto from 'node:crypto';
import type { EdgeWebhookEnvelope, WebhookPipelineStage } from '@powerstation/shared';
import type { RawEventsDao } from '../../db/index.js';
import type { WebhookSourceConfig } from '../../webhook/source-loader.js';
import { computeEnvelopeDedupKey } from '../../webhook/edge-consumer.js';

export function verifyHmacSha256(
  rawBody: string,
  providedHeader: string | undefined,
  secret: string,
  prefix = 'sha256=',
): boolean {
  if (!providedHeader || !secret) return false;
  const expected = `${prefix}${crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`;
  const a = Buffer.from(providedHeader.trim(), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export class TokenBucketRateLimiter {
  private tokens: number;
  private lastRefillMs: number;
  private lastStormAlertMs = 0;

  constructor(
    private readonly capacity: number,
    private readonly refillPerSec: number,
    private readonly stormAlertCooldownMs: number,
  ) {
    this.tokens = capacity;
    this.lastRefillMs = Date.now();
  }

  consume(nowMs = Date.now()): { allowed: boolean; emitStormAlert: boolean } {
    const elapsedSec = Math.max(0, (nowMs - this.lastRefillMs) / 1000);
    this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.refillPerSec);
    this.lastRefillMs = nowMs;

    if (this.tokens >= 1) {
      this.tokens -= 1;
      return { allowed: true, emitStormAlert: false };
    }

    const emitStormAlert = nowMs - this.lastStormAlertMs >= this.stormAlertCooldownMs;
    if (emitStormAlert) {
      this.lastStormAlertMs = nowMs;
    }
    return { allowed: false, emitStormAlert };
  }
}

export interface PipelineStageRecord {
  stage: 'auth' | 'challenge' | 'prefilter' | 'dedup' | 'rate_limit';
  passed: boolean;
  detail: string;
}

export interface GenericPipelineResult {
  eventId: string;
  finalStage: WebhookPipelineStage;
  drop: boolean;
  dropReason?: string;
  challengeResponse?: string;
  stormAlert?: boolean;
  enrichedPayload?: unknown;
  stages: PipelineStageRecord[];
}

export interface GenericPipelineOptions {
  config: WebhookSourceConfig;
  secret?: string;
  rawEventsDao?: RawEventsDao;
  rateLimiter?: TokenBucketRateLimiter;
  dryRun?: boolean;
}

/**
 * FR-WH-02 5 阶段 Webhook 管线：
 * auth → challenge → prefilter → dedup → rate_limit（含风暴单条告警熔断）
 */
export class GenericWebhookPipeline {
  private readonly rateLimiter: TokenBucketRateLimiter;

  constructor(private readonly opts: GenericPipelineOptions) {
    this.rateLimiter =
      opts.rateLimiter ??
      new TokenBucketRateLimiter(
        opts.config.rateLimit.capacity,
        opts.config.rateLimit.refillPerSec,
        opts.config.rateLimit.stormAlertCooldownSec * 1000,
      );
  }

  private verifyAuth(envelope: EdgeWebhookEnvelope): { ok: boolean; detail: string } {
    const auth = this.opts.config.auth;
    if (auth.type === 'none') {
      return { ok: true, detail: 'auth=none' };
    }
    if (auth.type === 'path_token') {
      return {
        ok: envelope.pathTokenVerified,
        detail: envelope.pathTokenVerified ? 'path_token verified' : 'path_token invalid',
      };
    }
    if (auth.type === 'bearer') {
      const headerKey = (auth.headerName ?? 'authorization').toLowerCase();
      const raw = envelope.headers[headerKey] ?? '';
      const expected = `Bearer ${this.opts.secret ?? ''}`;
      const ok = Boolean(this.opts.secret) && raw === expected;
      return { ok, detail: ok ? 'bearer verified' : 'bearer mismatch' };
    }
    if (auth.type === 'hmac_sha256') {
      const headerKey = (auth.headerName ?? 'x-hub-signature-256').toLowerCase();
      const ok = verifyHmacSha256(
        envelope.rawBody,
        envelope.headers[headerKey],
        this.opts.secret ?? '',
        auth.signaturePrefix ?? 'sha256=',
      );
      return { ok, detail: ok ? 'hmac_sha256 verified' : 'hmac_sha256 mismatch' };
    }
    return { ok: false, detail: 'unknown auth type' };
  }

  run(envelope: EdgeWebhookEnvelope): GenericPipelineResult {
    const stages: PipelineStageRecord[] = [];
    const eventId = `ev_${envelope.envelopeId}`;
    const dedupKey = computeEnvelopeDedupKey(envelope);

    // Stage 1: Auth
    const authCheck = this.verifyAuth(envelope);
    stages.push({ stage: 'auth', passed: authCheck.ok, detail: authCheck.detail });
    if (!authCheck.ok) {
      return {
        eventId,
        finalStage: 'FAILED',
        drop: true,
        dropReason: `AUTH_FAILED:${authCheck.detail}`,
        stages,
      };
    }

    // Parse JSON payload once
    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(envelope.rawBody) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = { raw: envelope.rawBody };
    }

    // Stage 2: Challenge handshake (e.g. URL verification challenge)
    if (typeof payload['challenge'] === 'string' && payload['challenge'].length > 0) {
      stages.push({ stage: 'challenge', passed: true, detail: 'challenge detected' });
      return {
        eventId,
        finalStage: 'PREFILTERED',
        drop: true,
        dropReason: 'CHALLENGE_HANDSHAKE',
        challengeResponse: payload['challenge'],
        stages,
      };
    }
    stages.push({ stage: 'challenge', passed: true, detail: 'not a challenge' });

    // Stage 3: Prefilter (headers, action, actor noise)
    const pf = this.opts.config.prefilter;
    for (const [hdrName, blockedVals] of Object.entries(pf.ignoreHeaders)) {
      const actual = envelope.headers[hdrName.toLowerCase()];
      if (actual && blockedVals.includes(actual)) {
        const reason = `PREFILTER_HEADER:${hdrName}=${actual}`;
        stages.push({ stage: 'prefilter', passed: false, detail: reason });
        if (!this.opts.dryRun) {
          this.opts.rawEventsDao?.updateStage(eventId, 'PREFILTERED', { dropReason: reason });
        }
        return { eventId, finalStage: 'PREFILTERED', drop: true, dropReason: reason, stages };
      }
    }
    const actionVal = typeof payload['action'] === 'string' ? payload['action'] : '';
    if (actionVal && pf.ignoreActions.includes(actionVal)) {
      const reason = `PREFILTER_ACTION:${actionVal}`;
      stages.push({ stage: 'prefilter', passed: false, detail: reason });
      if (!this.opts.dryRun) {
        this.opts.rawEventsDao?.updateStage(eventId, 'PREFILTERED', { dropReason: reason });
      }
      return { eventId, finalStage: 'PREFILTERED', drop: true, dropReason: reason, stages };
    }
    const actorLogin =
      typeof (payload['sender'] as Record<string, unknown> | undefined)?.['login'] === 'string'
        ? String((payload['sender'] as Record<string, unknown>)['login'])
        : '';
    if (actorLogin && pf.ignoreActors.includes(actorLogin)) {
      const reason = `PREFILTER_ACTOR:${actorLogin}`;
      stages.push({ stage: 'prefilter', passed: false, detail: reason });
      if (!this.opts.dryRun) {
        this.opts.rawEventsDao?.updateStage(eventId, 'PREFILTERED', { dropReason: reason });
      }
      return { eventId, finalStage: 'PREFILTERED', drop: true, dropReason: reason, stages };
    }
    stages.push({ stage: 'prefilter', passed: true, detail: 'passed prefilter' });

    // Stage 4: Dedup (SQLite UNIQUE(dedup_key) when not dryRun)
    if (!this.opts.dryRun && this.opts.rawEventsDao) {
      const inserted = this.opts.rawEventsDao.insertIdempotent({
        eventId,
        source: envelope.source,
        dedupKey,
        eventType: actionVal || envelope.headers['x-github-event'] || 'webhook',
        payloadJson: envelope.rawBody,
        pipelineStage: 'INGESTED',
        receivedAtMs: envelope.receivedAtMs,
      });
      if (!inserted) {
        const reason = `DEDUP_DUPLICATE:${dedupKey}`;
        stages.push({ stage: 'dedup', passed: false, detail: reason });
        return { eventId, finalStage: 'PREFILTERED', drop: true, dropReason: reason, stages };
      }
    }
    stages.push({ stage: 'dedup', passed: true, detail: `dedupKey=${dedupKey}` });

    // Stage 5: Rate limit + storm breaker
    const rl = this.rateLimiter.consume();
    if (!rl.allowed) {
      const reason = 'RATE_LIMIT_STORM_BREAKER';
      stages.push({
        stage: 'rate_limit',
        passed: false,
        detail: rl.emitStormAlert ? 'rate limited (storm alert emitted)' : 'rate limited (suppressed)',
      });
      if (!this.opts.dryRun) {
        this.opts.rawEventsDao?.updateStage(eventId, 'PREFILTERED', { dropReason: reason });
      }
      return {
        eventId,
        finalStage: 'PREFILTERED',
        drop: true,
        dropReason: reason,
        stormAlert: rl.emitStormAlert,
        stages,
      };
    }
    stages.push({ stage: 'rate_limit', passed: true, detail: 'token granted' });

    return {
      eventId,
      finalStage: 'INGESTED',
      drop: false,
      enrichedPayload: payload,
      stages,
    };
  }
}
