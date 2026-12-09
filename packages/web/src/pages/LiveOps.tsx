import { useCallback, useEffect, useState } from 'react';
import { Activity, CheckCircle2, Layers, ShieldAlert } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { ApprovalPanel, type ApprovalItem } from '../components/ApprovalPanel';
import { LiveLogTail } from '../components/LiveLogTail';
import { TaskStreamDrawer, type TraceEventItem } from '../components/TaskStreamDrawer';
import { TaskTable, type SessionSummary, type TaskRunSummary } from '../components/TaskTable';

export interface LiveOpsProps {
  liveTracesBySession: Record<string, TraceEventItem[]>;
  refreshToken: number;
}

export function LiveOps({ liveTracesBySession, refreshToken }: LiveOpsProps) {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [runs, setRuns] = useState<TaskRunSummary[]>([]);
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);

  const loadSnapshot = useCallback(async () => {
    try {
      const [tasksRes, apprRes] = await Promise.all([
        apiRequest<{ sessions: SessionSummary[]; runs: TaskRunSummary[] }>('/tasks'),
        apiRequest<{ approvals: ApprovalItem[] }>('/approvals'),
      ]);
      setSessions(tasksRes.data.sessions);
      setRuns(tasksRes.data.runs);
      setApprovals(apprRes.data.approvals);
      setSelectedSessionId((prev) => prev ?? tasksRes.data.sessions[0]?.session_id ?? 'chat:main');
    } catch {
      // ignore transient network error
    }
  }, []);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot, refreshToken]);

  const handleStopSession = async (sessionId: string) => {
    await apiRequest(`/tasks/${encodeURIComponent(sessionId)}/actions`, {
      method: 'POST',
      body: { action: 'stop' },
    });
    void loadSnapshot();
  };

  const activeTraces = selectedSessionId ? (liveTracesBySession[selectedSessionId] ?? []) : [];
  const runningCount = runs.filter((r) => r.status === 'RUNNING').length;
  const pendingApprovalCount = approvals.filter((a) => a.status === 'PENDING').length;
  const completedCount = runs.filter((r) => r.status === 'COMPLETED').length;

  return (
    <div className="space-y-5">
      {/* KPI Overview Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="surface-card surface-card-hover rounded-2xl p-4 flex items-center justify-between">
          <div>
            <div className="text-[11px] text-slate-400">活跃会话</div>
            <div className="text-2xl font-semibold text-white mt-1 font-mono">{sessions.length}</div>
          </div>
          <div className="p-2.5 rounded-xl bg-emerald-500/12 text-emerald-400">
            <Layers className="w-5 h-5" />
          </div>
        </div>
        <div className="surface-card surface-card-hover rounded-2xl p-4 flex items-center justify-between">
          <div>
            <div className="text-[11px] text-slate-400">运行中任务</div>
            <div className="text-2xl font-semibold text-sky-300 mt-1 font-mono">{runningCount}</div>
          </div>
          <div className="p-2.5 rounded-xl bg-sky-500/12 text-sky-400">
            <Activity className="w-5 h-5" />
          </div>
        </div>
        <div className="surface-card surface-card-hover rounded-2xl p-4 flex items-center justify-between">
          <div>
            <div className="text-[11px] text-slate-400">待审批高危项</div>
            <div
              className={`text-2xl font-semibold mt-1 font-mono ${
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
            <div className="text-[11px] text-slate-400">近期已完成执行</div>
            <div className="text-2xl font-semibold text-emerald-300 mt-1 font-mono">{completedCount}</div>
          </div>
          <div className="p-2.5 rounded-xl bg-emerald-500/12 text-emerald-400">
            <CheckCircle2 className="w-5 h-5" />
          </div>
        </div>
      </div>

      <ApprovalPanel approvals={approvals} onDecided={() => void loadSnapshot()} />

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <TaskTable
          sessions={sessions}
          runs={runs}
          selectedSessionId={selectedSessionId}
          onSelectSession={setSelectedSessionId}
          onStopSession={(sid) => void handleStopSession(sid)}
        />
        <TaskStreamDrawer
          sessionId={selectedSessionId}
          traces={activeTraces}
          refreshToken={refreshToken}
          onInstructionSent={() => void loadSnapshot()}
        />
      </div>

      <LiveLogTail />
    </div>
  );
}
