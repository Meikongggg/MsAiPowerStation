import { useCallback, useEffect, useState } from 'react';
import { BarChart3, Cpu, Filter, RefreshCw, Sparkles, Wallet } from 'lucide-react';
import { apiRequest } from '../lib/api';

type RangeKey = 'today' | '7d' | '30d';

interface AnalyticsSummary {
  range: RangeKey;
  cliSnapshots: Array<{
    provider: string;
    window_type: string;
    used_requests: number;
    quota_pct: number | null;
    cooldown_until_ms: number | null;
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

export function Analytics() {
  const [range, setRange] = useState<RangeKey>('7d');
  const [data, setData] = useState<AnalyticsSummary | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (r: RangeKey) => {
    setLoading(true);
    try {
      const res = await apiRequest<AnalyticsSummary>(`/analytics/summary?range=${r}`);
      setData(res.data);
    } catch {
      setData(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(range);
  }, [range, load]);

  const budgetPct = data
    ? Math.min(100, (data.cost.totalCostUsd / Math.max(0.01, data.cost.dailyHardLimitUsd)) * 100)
    : 0;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-white">双 Pro 额度与原厂 API 账单洞察</h2>
          <p className="text-xs text-slate-400 mt-0.5">
            直读本地 SQLite 账本与事件漏斗，统计口径与钉钉 <code className="font-mono text-emerald-300">/cost</code> 完全一致
          </p>
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex rounded-xl border border-slate-800 bg-slate-950/80 p-1 text-xs gap-1">
            {(
              [
                { id: 'today', label: '今日' },
                { id: '7d', label: '近 7 天' },
                { id: '30d', label: '近 30 天' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setRange(opt.id)}
                className={`px-3 py-1 rounded-lg transition-colors ${
                  range === opt.id
                    ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => void load(range)}
            className="p-2 rounded-xl bg-slate-900 border border-slate-800 text-slate-400 hover:text-white"
            title="刷新数据"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* 4 Core Real-Data Cards */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Card 1: Dual Pro Subscription Quota */}
        <section className="surface-card rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Sparkles className="w-4 h-4 text-emerald-400" />
              双 Pro 订阅额度仪
            </div>
            <span className="text-xs text-emerald-300 font-mono">
              等效节省 ${data?.cost.cliSavedEquivalentUsd.toFixed(2) ?? '0.00'}
            </span>
          </div>

          {!data || data.cliSnapshots.length === 0 ? (
            <div className="text-xs text-slate-500 py-6 text-center">
              暂无 CLI 订阅额度探测快照（触发一次 Codex / Antigravity CLI 对话后自动记录）
            </div>
          ) : (
            <div className="space-y-3">
              {data.cliSnapshots.map((snap) => {
                const pct = snap.quota_pct !== null ? Math.min(100, Math.round(snap.quota_pct * 100)) : 0;
                const cooling = Boolean(snap.cooldown_until_ms && snap.cooldown_until_ms > Date.now());
                return (
                  <div key={`${snap.provider}-${snap.window_type}`} className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-mono text-slate-200">
                        {snap.provider} · {snap.window_type}
                      </span>
                      <span className={cooling ? 'text-amber-300' : 'text-slate-400'}>
                        {cooling ? '429 冷却中' : `已调用 ${snap.used_requests} 次`}
                      </span>
                    </div>
                    <div className="h-2 rounded-full bg-slate-900 overflow-hidden">
                      <div
                        className={`h-full rounded-full ${cooling ? 'bg-amber-500' : 'bg-emerald-500'}`}
                        style={{ width: `${Math.max(4, pct)}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Card 2: API Cost & Prompt Cache Savings */}
        <section className="surface-card rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Wallet className="w-4 h-4 text-sky-400" />
              原厂 API 成本与缓存节省
            </div>
            <span
              className={`px-2 py-0.5 rounded-full text-[11px] border ${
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
              <div className="text-lg font-bold font-mono text-white mt-1">
                ${data?.cost.totalCostUsd.toFixed(4) ?? '0.0000'}
              </div>
            </div>
            <div className="rounded-xl bg-slate-950/70 border border-slate-800/80 p-3">
              <div className="text-slate-400">缓存命中率</div>
              <div className="text-lg font-bold font-mono text-emerald-400 mt-1">
                {((data?.cost.cacheHitRatio ?? 0) * 100).toFixed(1)}%
              </div>
            </div>
            <div className="rounded-xl bg-slate-950/70 border border-slate-800/80 p-3">
              <div className="text-slate-400">缓存节省</div>
              <div className="text-lg font-bold font-mono text-sky-400 mt-1">
                ${data?.cost.cacheSavedUsd.toFixed(4) ?? '0.0000'}
              </div>
            </div>
          </div>

          <div className="space-y-1.5 text-xs">
            <div className="flex justify-between text-slate-400">
              <span>每日预算水位</span>
              <span className="font-mono">
                软限 ${data?.cost.dailySoftLimitUsd ?? 0} / 硬限 ${data?.cost.dailyHardLimitUsd ?? 0}
              </span>
            </div>
            <div className="h-2.5 rounded-full bg-slate-900 overflow-hidden">
              <div
                className={`h-full rounded-full transition-all ${
                  budgetPct >= 100 ? 'bg-red-500' : budgetPct >= 80 ? 'bg-amber-500' : 'bg-sky-500'
                }`}
                style={{ width: `${Math.max(2, budgetPct)}%` }}
              />
            </div>
          </div>
        </section>

        {/* Card 3: Routing & Tier Efficiency */}
        <section className="surface-card rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Cpu className="w-4 h-4 text-violet-400" />
              L0–L3 路由占比与调度效能
            </div>
            <span className="text-xs text-slate-400">
              升级 {data?.routing.escalationCount ?? 0} 次 · 回退 {data?.routing.fallbackCount ?? 0} 次
            </span>
          </div>

          {!data || data.routing.byTier.length === 0 ? (
            <div className="text-xs text-slate-500 py-6 text-center">当前时间范围暂无模型调用记录</div>
          ) : (
            <div className="space-y-2.5">
              {data.routing.byTier.map((row) => {
                const share =
                  data.routing.totalRequests > 0
                    ? Math.round((row.requests / data.routing.totalRequests) * 100)
                    : 0;
                return (
                  <div key={row.tier} className="space-y-1 text-xs">
                    <div className="flex justify-between">
                      <span className="font-mono text-slate-200">{row.tier}</span>
                      <span className="text-slate-400 font-mono">
                        {row.requests} 次 ({share}%) · 均耗 {Math.round(row.avg_latency_ms)}ms
                      </span>
                    </div>
                    <div className="h-2 rounded-full bg-slate-900 overflow-hidden">
                      <div className="h-full rounded-full bg-violet-500" style={{ width: `${Math.max(3, share)}%` }} />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Card 4: Webhook 5-Stage Noise Reduction Funnel */}
        <section className="surface-card rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Filter className="w-4 h-4 text-amber-400" />
              Webhook 5 级噪音压降漏斗
            </div>
            <span className="text-xs font-mono text-emerald-300">
              噪音压降 {((data?.webhookFunnel.noiseReductionRatio ?? 0) * 100).toFixed(1)}%
            </span>
          </div>

          {!data || data.webhookFunnel.totalInbound === 0 ? (
            <div className="text-xs text-slate-500 py-6 text-center">当前时间范围暂无外部 Webhook 入站事件</div>
          ) : (
            <div className="space-y-2.5">
              {Object.entries(data.webhookFunnel.stages).map(([stage, cnt]) => {
                const pct =
                  data.webhookFunnel.totalInbound > 0
                    ? Math.round((cnt / data.webhookFunnel.totalInbound) * 100)
                    : 0;
                return (
                  <div key={stage} className="space-y-1 text-xs">
                    <div className="flex justify-between">
                      <span className="text-slate-200">{STAGE_LABELS[stage] ?? stage}</span>
                      <span className="font-mono text-slate-400">
                        {cnt} 条 ({pct}%)
                      </span>
                    </div>
                    <div className="h-2 rounded-full bg-slate-900 overflow-hidden">
                      <div
                        className={`h-full rounded-full ${stage === 'DISPATCHED' ? 'bg-emerald-500' : 'bg-amber-500/80'}`}
                        style={{ width: `${Math.max(cnt > 0 ? 4 : 0, pct)}%` }}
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
                <div className="text-base font-bold text-white mt-1">{ch.requests} 次</div>
                <div className="text-[11px] font-mono text-slate-500">${ch.cost_usd.toFixed(4)}</div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
