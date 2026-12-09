import { Hono } from 'hono';
import type { PowerKernel } from '../../kernel/power-kernel.js';

export type AnalyticsRange = 'today' | '7d' | '30d';

function resolveSinceMs(range: AnalyticsRange, nowMs = Date.now()): number {
  if (range === '30d') return nowMs - 30 * 24 * 3600 * 1000;
  if (range === '7d') return nowMs - 7 * 24 * 3600 * 1000;
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function createAnalyticsRoutes(deps: { kernel: PowerKernel }): Hono {
  const app = new Hono();

  app.get('/summary', (c) => {
    const rawRange = c.req.query('range');
    const range: AnalyticsRange =
      rawRange === '7d' || rawRange === '30d' ? rawRange : 'today';
    const sinceMs = resolveSinceMs(range);
    const db = deps.kernel.ctx.db;
    const modelsCfg = deps.kernel.ctx.configBus.getModelsConfig();

    // 1. Dual Pro CLI quota snapshots
    const cliSnapshots = db
      .prepare('SELECT * FROM cli_quota_snapshots ORDER BY provider ASC, window_type ASC')
      .all() as Array<{
      provider: string;
      window_type: string;
      used_requests: number;
      estimated_tokens: number;
      quota_pct: number | null;
      cooldown_until_ms: number | null;
      last_probe_at_ms: number;
    }>;

    // 2. API Cost & Cache metrics
    const totals = db
      .prepare(
        `SELECT
           COALESCE(SUM(cost_usd), 0) AS total_cost_usd,
           COALESCE(SUM(cache_saved_usd), 0) AS total_cache_saved_usd,
           COALESCE(SUM(estimated_api_equivalent_usd), 0) AS cli_saved_equiv_usd,
           COALESCE(SUM(input_tokens), 0) AS total_input_tokens,
           COALESCE(SUM(cached_input_tokens), 0) AS total_cached_tokens,
           COALESCE(SUM(output_tokens), 0) AS total_output_tokens,
           COALESCE(SUM(is_escalation), 0) AS escalation_count,
           COALESCE(SUM(is_fallback), 0) AS fallback_count,
           COUNT(*) AS total_requests
         FROM model_usage_ledger
         WHERE ts_ms >= ?`,
      )
      .get(sinceMs) as {
      total_cost_usd: number;
      total_cache_saved_usd: number;
      cli_saved_equiv_usd: number;
      total_input_tokens: number;
      total_cached_tokens: number;
      total_output_tokens: number;
      escalation_count: number;
      fallback_count: number;
      total_requests: number;
    };

    const byTier = db
      .prepare(
        `SELECT tier, COUNT(*) AS requests, COALESCE(SUM(cost_usd), 0) AS cost_usd,
                COALESCE(AVG(latency_ms), 0) AS avg_latency_ms
         FROM model_usage_ledger
         WHERE ts_ms >= ?
         GROUP BY tier
         ORDER BY tier ASC`,
      )
      .all(sinceMs) as Array<{
      tier: string;
      requests: number;
      cost_usd: number;
      avg_latency_ms: number;
    }>;

    const byChannel = db
      .prepare(
        `SELECT channel, COUNT(*) AS requests, COALESCE(SUM(cost_usd), 0) AS cost_usd
         FROM model_usage_ledger
         WHERE ts_ms >= ?
         GROUP BY channel
         ORDER BY requests DESC`,
      )
      .all(sinceMs) as Array<{
      channel: string;
      requests: number;
      cost_usd: number;
    }>;

    // 3. Webhook 5-stage noise reduction funnel
    const funnelRows = db
      .prepare(
        `SELECT pipeline_stage, COUNT(*) AS cnt
         FROM raw_events
         WHERE received_at_ms >= ?
         GROUP BY pipeline_stage`,
      )
      .all(sinceMs) as Array<{ pipeline_stage: string; cnt: number }>;

    const funnelMap: Record<string, number> = {
      INGESTED: 0,
      PREFILTERED: 0,
      DEBOUNCED: 0,
      L1_ARCHIVED: 0,
      DISPATCHED: 0,
      FAILED: 0,
    };
    let totalWebhooks = 0;
    for (const r of funnelRows) {
      funnelMap[r.pipeline_stage] = r.cnt;
      totalWebhooks += r.cnt;
    }
    const dispatchedCount = funnelMap['DISPATCHED'] ?? 0;
    const noiseReductionRatio =
      totalWebhooks > 0 ? Math.max(0, 1 - dispatchedCount / totalWebhooks) : 0;

    const cacheHitRatio =
      totals.total_input_tokens > 0
        ? Math.min(1, totals.total_cached_tokens / totals.total_input_tokens)
        : 0;

    const budgetAlertLevel =
      totals.total_cost_usd >= modelsCfg.budget.daily_hard_limit_usd
        ? 'LIMIT_100'
        : totals.total_cost_usd >= modelsCfg.budget.daily_soft_limit_usd
          ? 'WARN_80'
          : 'NORMAL';

    return c.json({
      ok: true,
      data: {
        range,
        sinceMs,
        cliSnapshots,
        cost: {
          totalCostUsd: Number(totals.total_cost_usd.toFixed(6)),
          cacheSavedUsd: Number(totals.total_cache_saved_usd.toFixed(6)),
          cliSavedEquivalentUsd: Number(totals.cli_saved_equiv_usd.toFixed(4)),
          dailySoftLimitUsd: modelsCfg.budget.daily_soft_limit_usd,
          dailyHardLimitUsd: modelsCfg.budget.daily_hard_limit_usd,
          budgetAlertLevel,
          cacheHitRatio: Number(cacheHitRatio.toFixed(4)),
        },
        routing: {
          totalRequests: totals.total_requests,
          escalationCount: totals.escalation_count,
          fallbackCount: totals.fallback_count,
          byTier,
          byChannel,
        },
        webhookFunnel: {
          totalInbound: totalWebhooks,
          stages: funnelMap,
          dispatchedCount,
          noiseReductionRatio: Number(noiseReductionRatio.toFixed(4)),
        },
      },
      serverTimeMs: Date.now(),
    });
  });

  return app;
}
