import { Square } from 'lucide-react';

export interface SessionSummary {
  session_id: string;
  short_id_label: string | null;
  title: string;
  status: string;
  updated_at_ms: number;
}

export interface TaskRunSummary {
  run_id: string;
  session_id: string;
  status: string;
  current_tier: string | null;
  started_at_ms: number;
}

export interface TaskTableProps {
  sessions: SessionSummary[];
  runs: TaskRunSummary[];
  selectedSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  onStopSession: (sessionId: string) => void;
}

const STATUS_STYLE: Record<string, string> = {
  WAITING_APPROVAL: 'bg-red-950 text-red-300 border-red-800',
  INTERRUPTED: 'bg-amber-950 text-amber-300 border-amber-800',
  RUNNING: 'bg-sky-950 text-sky-300 border-sky-800',
  ACTIVE: 'bg-emerald-950 text-emerald-300 border-emerald-800',
  COMPLETED: 'bg-slate-800 text-slate-300 border-slate-700',
  FAILED: 'bg-red-950/70 text-red-400 border-red-900',
  CANCELLED: 'bg-slate-900 text-slate-500 border-slate-800',
};

export function TaskTable({
  sessions,
  runs,
  selectedSessionId,
  onSelectSession,
  onStopSession,
}: TaskTableProps) {
  const latestRunBySession = new Map<string, TaskRunSummary>();
  for (const r of runs) {
    if (!latestRunBySession.has(r.session_id)) {
      latestRunBySession.set(r.session_id, r);
    }
  }

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/50 overflow-hidden">
      <div className="px-4 py-2.5 border-b border-slate-800 text-xs font-semibold text-slate-300">
        会话与活跃任务（{sessions.length}）
      </div>
      {sessions.length === 0 ? (
        <div className="p-6 text-center text-xs text-slate-500">
          暂无活跃会话。在钉钉单聊发送消息或在右侧直接发起指令即可开始。
        </div>
      ) : (
        <div className="divide-y divide-slate-800/70 max-h-[420px] overflow-y-auto">
          {sessions.map((s) => {
            const latestRun = latestRunBySession.get(s.session_id);
            const displayStatus = latestRun?.status ?? s.status;
            const selected = selectedSessionId === s.session_id;
            const badgeClass =
              STATUS_STYLE[displayStatus] ?? 'bg-slate-800 text-slate-300 border-slate-700';

            return (
              <div
                key={s.session_id}
                onClick={() => onSelectSession(s.session_id)}
                className={`px-4 py-3 cursor-pointer flex items-center justify-between gap-2 transition-colors ${
                  selected ? 'bg-slate-800/80' : 'hover:bg-slate-800/40'
                }`}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    {s.short_id_label && (
                      <span className="font-mono text-xs text-emerald-400">{s.short_id_label}</span>
                    )}
                    <span className="text-sm font-medium text-slate-100 truncate">{s.title}</span>
                  </div>
                  <div className="text-xs text-slate-500 font-mono truncate mt-0.5">
                    {s.session_id} {latestRun?.current_tier ? `· ${latestRun.current_tier}` : ''}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className={`px-2 py-0.5 rounded-full border text-[11px] font-mono ${badgeClass}`}>
                    {displayStatus}
                  </span>
                  {displayStatus === 'RUNNING' && (
                    <button
                      type="button"
                      title="停止当前任务"
                      onClick={(e) => {
                        e.stopPropagation();
                        onStopSession(s.session_id);
                      }}
                      className="p-1 rounded bg-red-950/70 hover:bg-red-900 text-red-300"
                    >
                      <Square className="w-3 h-3" />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
