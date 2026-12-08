import type { ReactNode } from 'react';
import { Activity, BarChart3, OctagonAlert, Settings2, Terminal } from 'lucide-react';
import type { SystemHealthSnapshot } from '@powerstation/shared';

export type MainScreenId = 'live-ops' | 'analytics' | 'integrations' | 'logs-skills';

export interface AppShellProps {
  activeScreen: MainScreenId;
  onNavigate: (screen: MainScreenId) => void;
  health: SystemHealthSnapshot | null;
  sseConnected: boolean;
  onKillSwitch: () => void;
  children: ReactNode;
}

const NAV_ITEMS: Array<{ id: MainScreenId; label: string; icon: typeof Activity }> = [
  { id: 'live-ops', label: 'Live Ops', icon: Activity },
  { id: 'analytics', label: 'Analytics & Quota', icon: BarChart3 },
  { id: 'integrations', label: 'Integrations & Config', icon: Settings2 },
  { id: 'logs-skills', label: 'Logs & Skills', icon: Terminal },
];

export function AppShell({
  activeScreen,
  onNavigate,
  health,
  sseConnected,
  onKillSwitch,
  children,
}: AppShellProps) {
  return (
    <div className="min-h-screen flex flex-col bg-slate-950 text-slate-100">
      {/* Safe Mode / Offline / Kill Switch Banners */}
      {health?.safeModeActive && (
        <div className="bg-red-900/90 border-b border-red-500 px-4 py-2 text-sm text-red-100 flex items-center justify-between">
          <span>⚠️ Safe Mode 已激活（5 分钟内连续异常退出 ≥3 次）：仅保留 4789 排障后台与配置回滚。</span>
        </div>
      )}
      {health?.offlineModeActive && (
        <div className="bg-amber-900/80 border-b border-amber-500 px-4 py-1.5 text-xs text-amber-100">
          📡 当前处于离线生存模式：本地指挥舱 100% 可用，IM 出站暂存 Outbox。
        </div>
      )}

      {/* Top Health Bar (48px) */}
      <header className="h-12 border-b border-slate-800 bg-slate-900/80 backdrop-blur px-4 flex items-center justify-between gap-4">
        <div className="flex items-center gap-6">
          <div className="font-semibold tracking-tight text-sm flex items-center gap-2">
            <span className="h-2.5 w-2.5 rounded-full bg-emerald-400 inline-block" />
            MsAiPowerStation
          </div>
          <nav className="flex items-center gap-1">
            {NAV_ITEMS.map(({ id, label, icon: Icon }) => {
              const active = activeScreen === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => onNavigate(id)}
                  className={`px-3 py-1.5 rounded-md text-xs font-medium flex items-center gap-1.5 transition-colors ${
                    active
                      ? 'bg-slate-800 text-white'
                      : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {label}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-3 text-xs">
          <span
            className={`px-2 py-0.5 rounded-full border ${
              sseConnected
                ? 'border-emerald-700 bg-emerald-950/60 text-emerald-300'
                : 'border-amber-700 bg-amber-950/60 text-amber-300'
            }`}
          >
            SSE: {sseConnected ? 'LIVE' : 'RECONNECTING'}
          </span>
          <span className="px-2 py-0.5 rounded-full border border-slate-700 bg-slate-900 text-slate-300">
            DingTalk: {health?.dingtalk.status ?? 'UNKNOWN'}
          </span>
          <button
            type="button"
            onClick={onKillSwitch}
            className={`px-2.5 py-1 rounded-md font-medium flex items-center gap-1 transition-colors ${
              health?.killSwitchActive
                ? 'bg-red-600 text-white hover:bg-red-500'
                : 'bg-red-950/80 border border-red-800 text-red-300 hover:bg-red-900'
            }`}
          >
            <OctagonAlert className="w-3.5 h-3.5" />
            {health?.killSwitchActive ? '解除急停' : '全局急停'}
          </button>
        </div>
      </header>

      <main className="flex-1 p-4 max-w-7xl w-full mx-auto">{children}</main>
    </div>
  );
}
