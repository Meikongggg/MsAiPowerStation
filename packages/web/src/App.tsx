import { useCallback, useEffect, useRef, useState } from 'react';
import type { SystemHealthSnapshot } from '@powerstation/shared';
import { CommandPalette } from './components/CommandPalette';
import { ConfirmDialog } from './components/ConfirmDialog';
import { AppShell, type MainScreenId } from './components/layout/AppShell';
import type { TraceEventItem } from './components/TaskStreamDrawer';
import { ToastProvider, useToast } from './components/ui/Toast';
import { useSse } from './hooks/useSse';
import { apiRequest } from './lib/api';
import { Analytics } from './pages/Analytics';
import { Integrations } from './pages/Integrations';
import { LiveOps } from './pages/LiveOps';
import { ModulesAndHistory } from './pages/ModulesAndHistory';

function AppInner() {
  const toast = useToast();
  const [screen, setScreen] = useState<MainScreenId>('live-ops');
  const [health, setHealth] = useState<SystemHealthSnapshot | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [tracesBySession, setTracesBySession] = useState<Record<string, TraceEventItem[]>>({});
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [killConfirmOpen, setKillConfirmOpen] = useState(false);
  const [killBusy, setKillBusy] = useState(false);
  const [sseDisconnectedLong, setSseDisconnectedLong] = useState(false);
  const [openConfigHistoryToken, setOpenConfigHistoryToken] = useState(0);

  const loadHealth = useCallback(async () => {
    try {
      const res = await apiRequest<{ snapshot?: SystemHealthSnapshot } | SystemHealthSnapshot>('/system/health');
      const snap = 'snapshot' in res.data && res.data.snapshot ? res.data.snapshot : (res.data as SystemHealthSnapshot);
      if (snap && snap.dingtalk) {
        setHealth(snap);
      }
    } catch {
      // 保留 SSE 后续重试，不阻塞页面渲染
    }
  }, []);

  // 首屏挂载立即预拉取健康快照，避免等待首次 SSE 心跳
  useEffect(() => {
    void loadHealth();
  }, [loadHealth]);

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
      } else if (envelope.type === 'system.killswitch') {
        setHealth((prev) => (prev ? { ...prev, killSwitchActive: envelope.payload.active } : prev));
        setRefreshToken((n) => n + 1);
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
    onResyncRequired: () => {
      void loadHealth();
      setRefreshToken((n) => n + 1);
    },
  });

  // SSE 断连超 3 秒显示警示；恢复重连后自动拉取最新快照
  const wasDisconnectedRef = useRef(false);
  useEffect(() => {
    if (connected) {
      setSseDisconnectedLong(false);
      if (wasDisconnectedRef.current) {
        wasDisconnectedRef.current = false;
        void loadHealth();
        setRefreshToken((n) => n + 1);
      }
      return;
    }
    const timer = window.setTimeout(() => {
      wasDisconnectedRef.current = true;
      setSseDisconnectedLong(true);
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [connected, loadHealth]);

  const executeKillSwitch = useCallback(async () => {
    const nextActive = !health?.killSwitchActive;
    setKillBusy(true);
    try {
      await apiRequest('/system/kill-switch', {
        method: 'POST',
        body: { active: nextActive },
      });
      setKillConfirmOpen(false);
      setHealth((prev) => (prev ? { ...prev, killSwitchActive: nextActive } : prev));
      setRefreshToken((n) => n + 1);
      toast.success(nextActive ? '已触发全局急停' : '已解除全局急停', nextActive ? '全部子进程组已中止，待审批项已取消。' : '任务调度与指令接收已恢复。');
    } catch (err) {
      toast.error('全局急停操作失败', err instanceof Error ? err.message : String(err));
    } finally {
      setKillBusy(false);
    }
  }, [health?.killSwitchActive, toast]);

  const handleOpenSafeModeRollback = useCallback(() => {
    setScreen('integrations');
    setOpenConfigHistoryToken((n) => n + 1);
  }, []);

  const nextKillActive = !health?.killSwitchActive;

  return (
    <>
      <AppShell
        activeScreen={screen}
        onNavigate={setScreen}
        health={health}
        sseConnected={connected}
        sseDisconnectedLong={sseDisconnectedLong}
        onKillSwitch={() => setKillConfirmOpen(true)}
        onOpenCommandPalette={() => setPaletteOpen(true)}
        onOpenSafeModeRollback={handleOpenSafeModeRollback}
      >
        {screen === 'live-ops' && (
          <LiveOps liveTracesBySession={tracesBySession} refreshToken={refreshToken} />
        )}
        {screen === 'analytics' && <Analytics />}
        {screen === 'integrations' && (
          <Integrations openHistoryToken={openConfigHistoryToken} />
        )}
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
        busy={killBusy}
        onConfirm={() => void executeKillSwitch()}
        onCancel={() => setKillConfirmOpen(false)}
      />
    </>
  );
}

export function App() {
  return (
    <ToastProvider>
      <AppInner />
    </ToastProvider>
  );
}
