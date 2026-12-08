import { useCallback, useEffect, useState } from 'react';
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
      // ignore initial unauthenticated load error before bootstrap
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

  return (
    <div className="space-y-4">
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
