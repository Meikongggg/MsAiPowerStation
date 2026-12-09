import { useCallback, useEffect, useState } from 'react';
import { Activity, CheckCircle2, Layers, RefreshCw, ShieldAlert } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { ApprovalPanel, type ApprovalItem } from '../components/ApprovalPanel';
import { LiveLogTail } from '../components/LiveLogTail';
import { TaskStreamDrawer, type TraceEventItem } from '../components/TaskStreamDrawer';
import { TaskTable, type SessionSummary, type TaskRunSummary } from '../components/TaskTable';
import { useToast } from '../components/ui/Toast';

export interface LiveOpsProps {
  liveTracesBySession: Record<string, TraceEventItem[]>;
  refreshToken: number;
}

export function LiveOps({ liveTracesBySession, refreshToken }: LiveOpsProps) {
  const toast = useToast();
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [runs, setRuns] = useState<TaskRunSummary[]>([]);
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadSnapshot = useCallback(async () => {
    setLoadError(null);
    try {
      const [tasksRes, apprRes] = await Promise.all([
        apiRequest<{ sessions: SessionSummary[]; runs: TaskRunSummary[] }>('/tasks'),
        apiRequest<{ approvals: ApprovalItem[] }>('/approvals'),
      ]);
      setSessions(tasksRes.data.sessions);
      setRuns(tasksRes.data.runs);
      setApprovals(apprRes.data.approvals);
      setSelectedSessionId((prev) => prev ?? tasksRes.data.sessions[0]?.session_id ?? 'chat:main');
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot, refreshToken]);

  const handleStopSession = async (sessionId: string) => {
    try {
      await apiRequest(`/tasks/${encodeURIComponent(sessionId)}/actions`, {
        method: 'POST',
        body: { action: 'stop' },
      });
      toast.success('已发送中止指令', sessionId);
      void loadSnapshot();
    } catch (err) {
      toast.error('中止任务失败', err instanceof Error ? err.message : String(err));
    }
  };

  const activeTraces = selectedSessionId ? (liveTracesBySession[selectedSessionId] ?? []) : [];
  const runningCount = runs.filter((r) => r.status === 'RUNNING').length;
  const pendingApprovalCount = approvals.filter((a) => a.status === 'PENDING').length;
  const completedCount = runs.filter((r) => r.status === 'COMPLETED').length;

  return (
    <div className="space-y-5">
      {loadError && (
        <div
          role="alert"
          className="surface-card rounded-2xl p-3.5 border-red-500/40 flex flex-wrap items-center justify-between gap-3 text-xs text-red-200"
        >
          <span>拉取实时任务与审批状态失败：{loadError}</span>
          <button
            type="button"
            onClick={() => void loadSnapshot()}
            className="px-3 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            重试
          </button>
        </div>
      )}

      {/* KPI Overview Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="surface-card surface-card-hover rounded-2xl p-4 flex items-center justify-between">
          <div>
            <div className="text-xs text-slate-400">活跃会话</div>
            <div className="text-2xl font-semibold text-white mt-1 font-mono tabular-nums">
              {sessions.length}
            </div>
          </div>
          <div className="p-2.5 rounded-xl bg-emerald-500/12 text-emerald-400">
            <Layers className="w-5 h-5" />
          </div>
        </div>
        <div className="surface-card surface-card-hover rounded-2xl p-4 flex items-center justify-between">
          <div>
            <div className="text-xs text-slate-400">运行中任务</div>
            <div className="text-2xl font-semibold text-sky-300 mt-1 font-mono tabular-nums">
              {runningCount}
            </div>
          </div>
          <div className="p-2.5 rounded-xl bg-sky-500/12 text-sky-400">
            <Activity className="w-5 h-5" />
          </div>
        </div>
        <div className="surface-card surface-card-hover rounded-2xl p-4 flex items-center justify-between">
          <div>
            <div className="text-xs text-slate-400">待审批高危项</div>
            <div
              className={`text-2xl font-semibold mt-1 font-mono tabular-nums ${
                pendingApprovalCount > 0 ? 'text-amber-300' : 'text-slate-200'
              }`}
            >
              {pendingApprovalCount}
            </div>
          </div>
          <div
            className={`p-2.5 rounded-xl ${
              pendingApprovalCount > 0
                ? 'bg-amber-500/15 text-amber-400'
                : 'bg-slate-800/80 text-slate-400'
            }`}
          >
            <ShieldAlert className="w-5 h-5" />
          </div>
        </div>
        <div className="surface-card surface-card-hover rounded-2xl p-4 flex items-center justify-between">
          <div>
            <div className="text-xs text-slate-400">近期已完成执行</div>
            <div className="text-2xl font-semibold text-emerald-300 mt-1 font-mono tabular-nums">
              {completedCount}
            </div>
          </div>
          <div className="p-2.5 rounded-xl bg-emerald-500/12 text-emerald-400">
            <CheckCircle2 className="w-5 h-5" />
          </div>
        </div>
      </div>

      <ApprovalPanel
        approvals={approvals}
        onDecided={() => void loadSnapshot()}
        onSelectSession={setSelectedSessionId}
      />

      {/* 5:7 Master-Detail Split */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 lg:h-[calc(100vh-290px)] lg:min-h-[480px] lg:max-h-[700px]">
        <div className="lg:col-span-5 min-h-0">
          <TaskTable
            sessions={sessions}
            runs={runs}
            selectedSessionId={selectedSessionId}
            onSelectSession={setSelectedSessionId}
            onStopSession={(sid) => void handleStopSession(sid)}
          />
        </div>
        <div className="lg:col-span-7 min-h-0">
          <TaskStreamDrawer
            sessionId={selectedSessionId}
            traces={activeTraces}
            refreshToken={refreshToken}
            onInstructionSent={() => void loadSnapshot()}
          />
        </div>
      </div>

      {/* 默认折叠的实时日志单行预览条 */}
      <LiveLogTail collapsible />
    </div>
  );
}
