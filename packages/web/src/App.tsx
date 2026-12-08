import { useCallback, useState } from 'react';
import type { SystemHealthSnapshot } from '@powerstation/shared';
import { AppShell, type MainScreenId } from './components/layout/AppShell';
import type { TraceEventItem } from './components/TaskStreamDrawer';
import { useSse } from './hooks/useSse';
import { apiRequest } from './lib/api';
import { Integrations } from './pages/Integrations';
import { LiveOps } from './pages/LiveOps';
import { ModulesAndHistory } from './pages/ModulesAndHistory';

export function App() {
  const [screen, setScreen] = useState<MainScreenId>('live-ops');
  const [health, setHealth] = useState<SystemHealthSnapshot | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [tracesBySession, setTracesBySession] = useState<Record<string, TraceEventItem[]>>({});

  const { connected } = useSse({
    topics: ['health', 'tasks', 'approvals', 'config', 'system'],
    onEvent: (envelope) => {
      if (envelope.type === 'health.snapshot') {
        setHealth(envelope.payload);
      } else if (envelope.type === 'approval.updated' || envelope.type === 'task.lifecycle') {
        setRefreshToken((n) => n + 1);
      } else if (envelope.type === 'task.trace') {
        const { sessionId, kind, summary } = envelope.payload;
        setTracesBySession((prev) => ({
          ...prev,
          [sessionId]: [...(prev[sessionId] ?? []).slice(-199), { tsMs: envelope.tsMs, kind, summary }],
        }));
      }
    },
    onResyncRequired: () => setRefreshToken((n) => n + 1),
  });

  const handleKillSwitch = useCallback(async () => {
    const nextActive = !health?.killSwitchActive;
    const confirmed = window.confirm(
      nextActive
        ? '确认触发全局急停（Kill Switch）？将立即强杀全部子进程组并取消待审批任务。'
        : '确认解除全局急停并恢复运转？',
    );
    if (!confirmed) return;
    await apiRequest('/system/kill-switch', {
      method: 'POST',
      body: { active: nextActive },
    });
    setRefreshToken((n) => n + 1);
  }, [health?.killSwitchActive]);

  return (
    <AppShell
      activeScreen={screen}
      onNavigate={setScreen}
      health={health}
      sseConnected={connected}
      onKillSwitch={() => void handleKillSwitch()}
    >
      {screen === 'live-ops' && (
        <LiveOps liveTracesBySession={tracesBySession} refreshToken={refreshToken} />
      )}
      {screen === 'analytics' && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-6">
          <h1 className="text-base font-semibold text-white">Analytics & Quota 双 Pro 额度与账单看板</h1>
          <p className="text-xs text-slate-400 mt-1">
            将在 Phase 4 接入 4 大 ECharts 核心图表（双 Pro 额度仪 / API 成本与 Cache 节省 / 路由效能 / Webhook 5 级漏斗）。
          </p>
        </div>
      )}
      {screen === 'integrations' && <Integrations />}
      {screen === 'logs-skills' && <ModulesAndHistory />}
    </AppShell>
  );
}
