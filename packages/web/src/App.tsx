import { useCallback, useEffect, useState } from 'react';
import type { SystemHealthSnapshot } from '@powerstation/shared';
import { CommandPalette } from './components/CommandPalette';
import { ConfirmDialog } from './components/ConfirmDialog';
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
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [killConfirmOpen, setKillConfirmOpen] = useState(false);

  // Global Cmd+K / Ctrl+K shortcut for Command Palette
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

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
          [sessionId]: [
            ...(prev[sessionId] ?? []).slice(-199),
            { tsMs: envelope.tsMs, kind, summary },
          ],
        }));
      }
    },
    onResyncRequired: () => setRefreshToken((n) => n + 1),
  });

  const executeKillSwitch = useCallback(async () => {
    const nextActive = !health?.killSwitchActive;
    setKillConfirmOpen(false);
    await apiRequest('/system/kill-switch', {
      method: 'POST',
      body: { active: nextActive },
    });
    setRefreshToken((n) => n + 1);
  }, [health?.killSwitchActive]);

  const nextKillActive = !health?.killSwitchActive;

  return (
    <>
      <AppShell
        activeScreen={screen}
        onNavigate={setScreen}
        health={health}
        sseConnected={connected}
        onKillSwitch={() => setKillConfirmOpen(true)}
        onOpenCommandPalette={() => setPaletteOpen(true)}
      >
        {screen === 'live-ops' && (
          <LiveOps liveTracesBySession={tracesBySession} refreshToken={refreshToken} />
        )}
        {screen === 'analytics' && (
          <div className="surface-card rounded-2xl p-6 space-y-3">
            <h2 className="text-base font-semibold text-white">双 Pro 订阅额度与原厂 API 账单看板</h2>
            <p className="text-xs text-slate-400 leading-relaxed">
              当前可在钉钉单聊发送 <code className="px-1.5 py-0.5 rounded bg-slate-800 text-emerald-300 font-mono">/cost</code> 查看实时双 Pro 额度与今日消费；
              可视化 4 大 ECharts 统计图表（双 Pro 额度仪 / API 成本与缓存节省 / 路由效能 / Webhook 5 级漏斗）将在 Phase 4 完整接入。
            </p>
          </div>
        )}
        {screen === 'integrations' && <Integrations />}
        {screen === 'logs-skills' && <ModulesAndHistory />}
      </AppShell>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onNavigate={setScreen}
        onKillSwitch={() => setKillConfirmOpen(true)}
      />

      <ConfirmDialog
        open={killConfirmOpen}
        title={nextKillActive ? '确认触发全局急停？' : '确认解除全局急停？'}
        description={
          nextKillActive
            ? '触发后将立即强杀全部运行中的子进程组，并自动取消当前所有待审批高危操作。'
            : '解除后将恢复任务调度与新指令接收。'
        }
        confirmLabel={nextKillActive ? '立即急停' : '解除急停'}
        danger={nextKillActive}
        onConfirm={() => void executeKillSwitch()}
        onCancel={() => setKillConfirmOpen(false)}
      />
    </>
  );
}
