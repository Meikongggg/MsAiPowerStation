import type { ReactNode } from 'react';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Command,
  History,
  OctagonAlert,
  Settings2,
  Terminal,
  WifiOff,
  Zap,
} from 'lucide-react';
import type { SystemHealthSnapshot } from '@powerstation/shared';

export type MainScreenId = 'live-ops' | 'analytics' | 'integrations' | 'logs-skills';

export interface AppShellProps {
  activeScreen: MainScreenId;
  onNavigate: (screen: MainScreenId) => void;
  health: SystemHealthSnapshot | null;
  sseConnected: boolean;
  sseDisconnectedLong?: boolean;
  onKillSwitch: () => void;
  onOpenCommandPalette: () => void;
  onOpenSafeModeRollback?: () => void;
  children: ReactNode;
}

const NAV_ITEMS: Array<{
  id: MainScreenId;
  label: string;
  desc: string;
  icon: typeof Activity;
}> = [
  { id: 'live-ops', label: '实时指挥', desc: '任务围观与审批', icon: Activity },
  { id: 'analytics', label: '额度与账单', desc: '双 Pro 与 API 成本', icon: BarChart3 },
  { id: 'integrations', label: '集成与配置', desc: '模块治理与密钥', icon: Settings2 },
  { id: 'logs-skills', label: '日志与排障', desc: '日志、Skills 与安全', icon: Terminal },
];

function summarizeHealthAnomalies(health: SystemHealthSnapshot | null): {
  anomalies: Array<{ label: string; target: MainScreenId }>;
  tooltip: string;
} {
  if (!health || !health.dingtalk) {
    return { anomalies: [], tooltip: '正在获取基础设施健康状态...' };
  }
  const anomalies: Array<{ label: string; target: MainScreenId }> = [];
  if (health.cli?.codex?.status === 'COOLDOWN') {
    anomalies.push({ label: 'Codex 冷却中', target: 'analytics' });
  } else if (health.cli?.codex?.status === 'UNAUTH') {
    anomalies.push({ label: 'Codex 未登录', target: 'integrations' });
  }
  if (health.cli?.gemini?.status === 'COOLDOWN') {
    anomalies.push({ label: 'Gemini 冷却中', target: 'analytics' });
  } else if (health.cli?.gemini?.status === 'UNAUTH') {
    anomalies.push({ label: 'Gemini 未登录', target: 'integrations' });
  }
  if (health.cfEdgeBuffer?.status === 'BACKLOG') {
    anomalies.push({ label: `边缘积压 ${health.cfEdgeBuffer.depth}`, target: 'analytics' });
  } else if (health.cfEdgeBuffer?.status === 'UNREACHABLE') {
    anomalies.push({ label: 'CF 边缘不可达', target: 'integrations' });
  }
  if ((health.worktrees?.orphanedDirty ?? 0) > 0) {
    anomalies.push({ label: `脏孤儿 Worktree ${health.worktrees.orphanedDirty}`, target: 'logs-skills' });
  }

  const tooltip = [
    `钉钉通道：${health.dingtalk.status}（待发 ${health.dingtalk.outboxCount ?? 0}）`,
    `CF 边缘缓冲：${health.cfEdgeBuffer?.status ?? 'UNKNOWN'}（积压 ${health.cfEdgeBuffer?.depth ?? 0}）`,
    `Codex CLI：${health.cli?.codex?.status ?? 'UNKNOWN'}`,
    `Gemini CLI：${health.cli?.gemini?.status ?? 'UNKNOWN'}`,
    `Worktrees：活跃 ${health.worktrees?.active ?? 0} / 脏孤儿 ${health.worktrees?.orphanedDirty ?? 0}`,
  ].join('\n');

  return { anomalies, tooltip };
}

export function AppShell({
  activeScreen,
  onNavigate,
  health,
  sseConnected,
  sseDisconnectedLong = false,
  onKillSwitch,
  onOpenCommandPalette,
  onOpenSafeModeRollback,
  children,
}: AppShellProps) {
  const activeNav = NAV_ITEMS.find((n) => n.id === activeScreen) ?? NAV_ITEMS[0]!;
  const dingtalkStatusText = !health
    ? '状态检测中'
    : health.dingtalk.status === 'CONNECTED'
      ? '钉钉在线'
      : health.dingtalk.status === 'RECONNECTING'
        ? '钉钉重连中'
        : health.dingtalk.status === 'CARD_DEGRADED'
          ? '钉钉降级'
          : '钉钉离线';
  const dingtalkOnline = health?.dingtalk.status === 'CONNECTED';
  const { anomalies, tooltip: healthTooltip } = summarizeHealthAnomalies(health);

  return (
    <div className="min-h-screen flex bg-transparent text-slate-100">
      {/* Left Fixed Viewport Sidebar */}
      <aside className="hidden md:flex sticky top-0 h-screen w-60 shrink-0 flex-col border-r border-slate-800/70 bg-[#080c15]/90 backdrop-blur-xl overflow-y-auto">
        <div className="h-14 shrink-0 px-4 flex items-center gap-2.5 border-b border-slate-800/70">
          <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-emerald-500 to-teal-600 flex items-center justify-center shadow-lg shadow-emerald-950/60">
            <Zap className="w-4 h-4 text-white" />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-semibold tracking-tight text-white truncate">
              智能体中枢
            </div>
            <div className="text-[11px] font-mono text-slate-400">MsAiPowerStation</div>
          </div>
        </div>

        <nav aria-label="主导航" className="flex-1 p-3 space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeScreen === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => onNavigate(item.id)}
                className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-left transition-all ${
                  active
                    ? 'bg-emerald-500/12 text-emerald-200 border border-emerald-500/25 shadow-sm'
                    : 'text-slate-300 border border-transparent hover:bg-slate-800/50 hover:text-white'
                }`}
              >
                <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-emerald-400' : 'text-slate-400'}`} />
                <div className="min-w-0">
                  <div className="text-xs font-semibold leading-tight">{item.label}</div>
                  <div className="text-[11px] text-slate-400 truncate mt-0.5">{item.desc}</div>
                </div>
              </button>
            );
          })}
        </nav>

        <div className="p-3 border-t border-slate-800/70 space-y-2.5 shrink-0">
          <button
            type="button"
            onClick={onOpenCommandPalette}
            className="w-full flex items-center justify-between px-3 py-2 rounded-xl bg-slate-900/90 hover:bg-slate-800/80 border border-slate-800 text-xs text-slate-300 hover:text-white transition-colors"
          >
            <span className="flex items-center gap-1.5 whitespace-nowrap">
              <Command className="w-3.5 h-3.5" />
              快捷指令
            </span>
            <kbd className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-950 border border-slate-700 text-slate-300">
              ⌘K
            </kbd>
          </button>

          <div
            className="px-3 py-2 rounded-xl bg-slate-900/60 border border-slate-800/70 flex items-center justify-between text-[11px]"
            title={healthTooltip}
          >
            <span className="flex items-center gap-2 text-slate-300">
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${
                  sseConnected ? 'bg-emerald-400 animate-pulse' : 'bg-amber-400'
                }`}
              />
              {sseConnected ? '实时通道已连接' : '实时通道重连中'}
            </span>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {health?.killSwitchActive && (
          <div
            role="alert"
            className="bg-red-950/95 border-b border-red-500/60 px-4 md:px-6 py-2.5 text-xs text-red-100 flex flex-wrap items-center justify-between gap-2"
          >
            <span className="flex items-center gap-2 font-medium">
              <OctagonAlert className="w-4 h-4 text-red-400 shrink-0" />
              全局急停已激活：所有任务调度、子进程与定时巡检均已冻结，需人工解除后方可恢复运转。
            </span>
            <button
              type="button"
              onClick={onKillSwitch}
              className="px-3 py-1 rounded-lg bg-red-600 hover:bg-red-500 text-white font-semibold whitespace-nowrap transition-colors"
            >
              解除急停
            </button>
          </div>
        )}
        {health?.safeModeActive && (
          <div
            role="alert"
            className="bg-red-950/90 border-b border-red-500/50 px-4 md:px-6 py-2.5 text-xs text-red-100 flex flex-wrap items-center justify-between gap-2"
          >
            <span>
              ⚠️ 安全模式已激活（5 分钟内连续异常退出 ≥3 次）：当前仅保留本地排障后台与配置回滚功能。
            </span>
            {onOpenSafeModeRollback && (
              <button
                type="button"
                onClick={onOpenSafeModeRollback}
                className="px-2.5 py-1 rounded-lg bg-red-900/80 hover:bg-red-800 border border-red-500/40 text-red-100 inline-flex items-center gap-1 whitespace-nowrap transition-colors"
              >
                <History className="w-3.5 h-3.5" />
                前往配置回滚
              </button>
            )}
          </div>
        )}
        {health?.offlineModeActive && (
          <div className="bg-amber-950/85 border-b border-amber-500/40 px-4 md:px-6 py-2 text-xs text-amber-100">
            📡 当前处于离线生存模式：本地指挥舱 100% 可用，外部通知暂存待发队列。
          </div>
        )}

        {/* Frosted Top Bar */}
        <header className="h-14 shrink-0 border-b border-slate-800/70 bg-[#080c15]/80 backdrop-blur-xl px-4 md:px-6 flex items-center justify-between gap-3 sticky top-0 z-20">
          <div className="flex items-center gap-3 min-w-0">
            <h1 className="text-sm font-semibold text-white truncate">{activeNav.label}</h1>
            <span className="hidden sm:inline text-xs text-slate-400 truncate">· {activeNav.desc}</span>
          </div>

          {/* Mobile compact nav */}
          <div className="flex md:hidden items-center gap-1">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = activeScreen === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onNavigate(item.id)}
                  title={item.label}
                  aria-label={item.label}
                  className={`p-2 rounded-lg ${
                    active ? 'bg-emerald-500/20 text-emerald-300' : 'text-slate-400 hover:bg-slate-800'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {sseDisconnectedLong && (
              <span
                role="status"
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-950/80 border border-amber-500/45 text-[11px] text-amber-200 whitespace-nowrap"
              >
                <WifiOff className="w-3 h-3 text-amber-400" />
                实时流重连中
              </span>
            )}

            {anomalies.length > 0 && (
              <button
                type="button"
                title={healthTooltip}
                onClick={() => onNavigate(anomalies[0]!.target)}
                className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-950/75 hover:bg-amber-900/75 border border-amber-500/40 text-[11px] text-amber-200 whitespace-nowrap transition-colors"
              >
                <AlertTriangle className="w-3 h-3 text-amber-400" />
                {anomalies.length === 1 ? anomalies[0]!.label : `${anomalies.length} 项设施告警`}
              </button>
            )}

            <button
              type="button"
              title={healthTooltip}
              onClick={() => onNavigate('integrations')}
              className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-900/90 hover:bg-slate-800/90 border border-slate-800 text-[11px] text-slate-200 whitespace-nowrap transition-colors"
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  !health ? 'bg-slate-400 animate-pulse' : dingtalkOnline ? 'bg-emerald-400' : 'bg-amber-400'
                }`}
              />
              {dingtalkStatusText}
            </button>

            <button
              type="button"
              onClick={onKillSwitch}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap transition-all ${
                health?.killSwitchActive
                  ? 'bg-red-600 text-white shadow-lg shadow-red-900/50 animate-pulse'
                  : 'bg-red-500/10 text-red-300 hover:bg-red-500/20 border border-red-500/30'
              }`}
            >
              <OctagonAlert className="w-3.5 h-3.5" />
              {health?.killSwitchActive ? '已急停（解除）' : '全局急停'}
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 md:p-6 max-w-[1440px] w-full mx-auto animate-fade-in">
          {children}
        </main>
      </div>
    </div>
  );
}
