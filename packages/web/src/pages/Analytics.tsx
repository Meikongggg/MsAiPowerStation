import { useCallback, useEffect, useState } from 'react';
import { BarChart3, Cpu, Filter, RefreshCw, Sparkles, Wallet } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { SegmentedTabs } from '../components/ui/Controls';
import { quotaDisplay, quotaWindowLabel } from './quota-display';

type RangeKey = 'today' | '7d' | '30d';

interface AnalyticsSummary {
  range: RangeKey;
  cliSnapshots: Array<{
    provider: string;
    window_type: string;
    used_requests: number;
    quota_pct: number | null;
    cooldown_until_ms: number | null;
    last_probe_at_ms: number;
  }>;
  cost: {
    totalCostUsd: number;
    cacheSavedUsd: number;
    cliSavedEquivalentUsd: number;
    dailySoftLimitUsd: number;
    dailyHardLimitUsd: number;
    budgetAlertLevel: 'NORMAL' | 'WARN_80' | 'LIMIT_100';
    cacheHitRatio: number;
  };
  routing: {
    totalRequests: number;
    escalationCount: number;
    fallbackCount: number;
    byTier: Array<{ tier: string; requests: number; cost_usd: number; avg_latency_ms: number }>;
    byChannel: Array<{ channel: string; requests: number; cost_usd: number }>;
  };
  webhookFunnel: {
    totalInbound: number;
    stages: Record<string, number>;
    dispatchedCount: number;
    noiseReductionRatio: number;
  };
}

const STAGE_LABELS: Record<string, string> = {
  INGESTED: '边缘入站',
  PREFILTERED: '硬过滤/去重拦截',
  DEBOUNCED: '防抖折叠合并',
  L1_ARCHIVED: 'L1 静默归档',
  DISPATCHED: '实际唤起 Agent',
  FAILED: '验签/处理失败',
};

function formatLatency(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatProbeTime(tsMs: number): string {
  if (!tsMs || tsMs <= 0) return '尚未探测';
  return `上次探测 ${new Date(tsMs).toLocaleTimeString()}`;
}

export function Analytics() {
  const [range, setRange] = useState<RangeKey>('7d');
  const [data, setData] = useState<AnalyticsSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (r: RangeKey) => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<AnalyticsSummary>(`/analytics/summary?range=${r}`);
      setData(res.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(range);
  }, [range, load]);

  const rangeDays = range === 'today' ? 1 : range === '7d' ? 7 : 30;
  const comparableDailyUsd = data ? data.cost.totalCostUsd / rangeDays : 0;
  const hardLimit = Math.max(0.01, data?.cost.dailyHardLimitUsd ?? 1);
  const softLimitPct = data
    ? Math.min(100, Math.max(0, (data.cost.dailySoftLimitUsd / hardLimit) * 100))
    : 80;
  const budgetPct = data ? Math.min(100, (comparableDailyUsd / hardLimit) * 100) : 0;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-white">双 Pro 额度与原厂 API 账单洞察</h2>
          <p className="text-xs text-slate-400 mt-0.5">
            直读本地 SQLite 账本与事件漏斗，统计口径与钉钉{' '}
            <code className="font-mono text-emerald-300">/cost</code> 完全一致
          </p>
        </div>

        <div className="flex items-center gap-2">
          <SegmentedTabs
            size="sm"
            value={range}
            onChange={setRange}
            options={[
              { id: 'today', label: '今日' },
              { id: '7d', label: '近 7 天' },
              { id: '30d', label: '近 30 天' },
            ]}
          />
          <button
            type="button"
            onClick={() => void load(range)}
            className="p-2 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-300 hover:text-white transition-colors"
            title="刷新数据"
            aria-label="刷新账单与额度数据"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="surface-card rounded-2xl p-3.5 border-red-500/40 flex flex-wrap items-center justify-between gap-3 text-xs text-red-200"
        >
          <span>拉取额度与账单数据失败：{error}</span>
          <button
            type="button"
            onClick={() => void load(range)}
            className="px-3 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            重试
          </button>
        </div>
      )}

      {/* 4 Core Real-Data Cards */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Card 1: Dual Pro Subscription Quota */}
        <section className="surface-card rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Sparkles className="w-4 h-4 text-emerald-400 shrink-0" />
              双 Pro 订阅额度仪
            </div>
            <span className="text-xs text-emerald-300 font-mono tabular-nums whitespace-nowrap">
              等效节省 ${data?.cost.cliSavedEquivalentUsd.toFixed(2) ?? '0.00'}
            </span>
          </div>

          {!data || data.cliSnapshots.length === 0 ? (
            <div className="text-xs text-slate-400 py-6 text-center">
              暂无 CLI 订阅额度探测快照（触发一次 Codex / Antigravity CLI 对话后自动记录）
            </div>
          ) : (
            <div className="space-y-3">
              {data.cliSnapshots.map((snap) => {
                const quota = quotaDisplay(snap.quota_pct, snap.last_probe_at_ms);
                const cooling = Boolean(snap.cooldown_until_ms && snap.cooldown_until_ms > Date.now());
                const unknown = quota.usedPct === null;
                return (
                  <div key={`${snap.provider}-${snap.window_type}`} className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
                      <span className="font-mono text-slate-200">
                        {quotaWindowLabel(snap.provider, snap.window_type)}
                      </span>
                      <span
                        className={`font-mono tabular-nums ${
                          cooling ? 'text-amber-300' : unknown ? 'text-slate-400' : 'text-slate-300'
                        }`}
                      >
                        {cooling ? '429 冷却中 · ' : ''}
                        {unknown
                          ? `暂无有效快照（${formatProbeTime(snap.last_probe_at_ms)}）`
                          : `已用 ${quota.usedPct}% · 剩余 ${quota.remainingPct}%`}{' '}
                        · 已调用 {snap.used_requests} 次
                      </span>
                    </div>
                    <div className="h-2 rounded-full bg-slate-900 overflow-hidden">
                      {quota.usedPct !== null && (
                        <div
                          className={`h-full rounded-full transition-all ${
                            cooling
                              ? 'bg-amber-500'
                              : quota.usedPct >= 85
                                ? 'bg-red-500'
                                : 'bg-emerald-500'
                          }`}
                          style={{ width: `${quota.usedPct}%` }}
                        />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Card 2: API Cost & Prompt Cache Savings */}
        <section className="surface-card rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Wallet className="w-4 h-4 text-sky-400 shrink-0" />
              原厂 API 成本与缓存节省
            </div>
            <span
              className={`px-2 py-0.5 rounded-full text-[11px] border whitespace-nowrap ${
                data?.cost.budgetAlertLevel === 'LIMIT_100'
                  ? 'bg-red-950/70 text-red-300 border-red-700/60'
                  : data?.cost.budgetAlertLevel === 'WARN_80'
                    ? 'bg-amber-950/70 text-amber-300 border-amber-700/60'
                    : 'bg-emerald-950/70 text-emerald-300 border-emerald-700/60'
              }`}
            >
              {data?.cost.budgetAlertLevel === 'LIMIT_100'
                ? '已触达硬上限'
                : data?.cost.budgetAlertLevel === 'WARN_80'
                  ? '接近软预警'
                  : '预算健康'}
            </span>
          </div>

          <div className="grid grid-cols-3 gap-3 text-xs">
            <div className="rounded-xl bg-slate-950/70 border border-slate-800/80 p-3">
              <div className="text-slate-400">累计花费</div>
              <div className="text-lg font-bold font-mono tabular-nums text-white mt-1">
                ${data?.cost.totalCostUsd.toFixed(4) ?? '0.0000'}
              </div>
            </div>
            <div className="rounded-xl bg-slate-950/70 border border-slate-800/80 p-3">
              <div className="text-slate-400">缓存命中率</div>
              <div className="text-lg font-bold font-mono tabular-nums text-emerald-400 mt-1">
                {((data?.cost.cacheHitRatio ?? 0) * 100).toFixed(1)}%
              </div>
            </div>
            <div className="rounded-xl bg-slate-950/70 border border-slate-800/80 p-3">
              <div className="text-slate-400">缓存节省</div>
              <div className="text-lg font-bold font-mono tabular-nums text-sky-400 mt-1">
                ${data?.cost.cacheSavedUsd.toFixed(4) ?? '0.0000'}
              </div>
            </div>
          </div>

          <div className="space-y-1.5 text-xs">
            <div className="flex flex-wrap justify-between gap-1 text-slate-400">
              <span>
                {range === 'today'
                  ? '今日预算水位'
                  : `近 ${rangeDays} 天日均水位（$${comparableDailyUsd.toFixed(4)}/天）`}
              </span>
              <span className="font-mono tabular-nums">
                软限 ${data?.cost.dailySoftLimitUsd ?? 0} / 硬限 ${data?.cost.dailyHardLimitUsd ?? 0}
              </span>
            </div>
            <div className="relative h-2.5 rounded-full bg-slate-900 overflow-hidden">
              <div
                className={`h-full rounded-full transition-all ${
                  budgetPct >= 100 ? 'bg-red-500' : budgetPct >= softLimitPct ? 'bg-amber-500' : 'bg-sky-500'
                }`}
                style={{
                  width: comparableDailyUsd > 0 ? `${Math.max(1, budgetPct)}%` : '0%',
                }}
              />
              {/* 软限警戒刻度线 */}
              <div
                title={`每日软预警线 ($${data?.cost.dailySoftLimitUsd ?? 0})`}
                className="absolute top-0 bottom-0 w-0.5 bg-amber-300/80"
                style={{ left: `${softLimitPct}%` }}
              />
            </div>
          </div>
        </section>

        {/* Card 3: Routing & Tier Efficiency */}
        <section className="surface-card rounded-2xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Cpu className="w-4 h-4 text-violet-400 shrink-0" />
              L0–L3 路由占比与调度效能
            </div>
            <span className="text-xs text-slate-400 font-mono tabular-nums">
              升级 {data?.routing.escalationCount ?? 0} 次 · 回退 {data?.routing.fallbackCount ?? 0} 次
            </span>
          </div>

          {!data || data.routing.byTier.length === 0 ? (
            <div className="text-xs text-slate-400 py-6 text-center">当前时间范围暂无模型调用记录</div>
          ) : (
            <div className="space-y-2.5">
              {data.routing.byTier.map((row) => {
                const share =
                  data.routing.totalRequests > 0
                    ? Math.round((row.requests / data.routing.totalRequests) * 100)
                    : 0;
                return (
                  <div key={row.tier} className="space-y-1 text-xs">
                    <div className="flex justify-between gap-2">
                      <span className="font-mono text-slate-200">{row.tier}</span>
                      <span className="text-slate-300 font-mono tabular-nums">
                        {row.requests} 次 ({share}%) · 均耗 {formatLatency(row.avg_latency_ms)}
                      </span>
                    </div>
                    <div className="h-2 rounded-full bg-slate-900 overflow-hidden">
                      <div
                        className="h-full rounded-full bg-violet-500 transition-all"
                        style={{ width: row.requests > 0 ? `${Math.max(2, share)}%` : '0%' }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Card 4: Webhook 5-Stage Noise Reduction Funnel */}
        <section className="surface-card rounded-2xl p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Filter className="w-4 h-4 text-amber-400 shrink-0" />
              Webhook 5 级噪音压降漏斗
            </div>
            <span className="text-xs font-mono tabular-nums text-emerald-300">
              噪音压降 {((data?.webhookFunnel.noiseReductionRatio ?? 0) * 100).toFixed(1)}%
            </span>
          </div>

          {!data || data.webhookFunnel.totalInbound === 0 ? (
            <div className="text-xs text-slate-400 py-6 text-center">当前时间范围暂无外部 Webhook 入站事件</div>
          ) : (
            <div className="space-y-2.5">
              {Object.entries(data.webhookFunnel.stages).map(([stage, cnt]) => {
                const pct =
                  data.webhookFunnel.totalInbound > 0
                    ? Math.round((cnt / data.webhookFunnel.totalInbound) * 100)
                    : 0;
                return (
                  <div key={stage} className="space-y-1 text-xs">
                    <div className="flex justify-between gap-2">
                      <span className="text-slate-200">{STAGE_LABELS[stage] ?? stage}</span>
                      <span className="font-mono tabular-nums text-slate-300">
                        {cnt} 条 ({pct}%)
                      </span>
                    </div>
                    <div className="h-2 rounded-full bg-slate-900 overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all ${
                          stage === 'DISPATCHED' ? 'bg-emerald-500' : 'bg-amber-500/80'
                        }`}
                        style={{ width: cnt > 0 ? `${Math.max(2, pct)}%` : '0%' }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {data && data.routing.byChannel.length > 0 && (
        <section className="surface-card rounded-2xl p-5 space-y-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <BarChart3 className="w-4 h-4 text-emerald-400" />
            各模型通道调用分布
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
            {data.routing.byChannel.map((ch) => (
              <div key={ch.channel} className="rounded-xl bg-slate-950/70 border border-slate-800/80 p-3">
                <div className="font-mono text-slate-300 truncate">{ch.channel}</div>
                <div className="text-base font-bold text-white mt-1 font-mono tabular-nums">
                  {ch.requests} 次
                </div>
                <div className="text-[11px] font-mono tabular-nums text-slate-400">
                  ${ch.cost_usd.toFixed(4)}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
