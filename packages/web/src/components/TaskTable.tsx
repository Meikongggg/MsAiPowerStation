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

const STATUS_META: Record<string, { label: string; badgeClass: string }> = {
  WAITING_APPROVAL: {
    label: '待审批',
    badgeClass: 'bg-amber-500/15 text-amber-300 border-amber-500/35',
  },
  INTERRUPTED: {
    label: '已中断',
    badgeClass: 'bg-orange-500/15 text-orange-300 border-orange-500/35',
  },
  RUNNING: {
    label: '运行中',
    badgeClass: 'bg-sky-500/15 text-sky-300 border-sky-500/35',
  },
  ACTIVE: {
    label: '活跃',
    badgeClass: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35',
  },
  COMPLETED: {
    label: '已完成',
    badgeClass: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25',
  },
  FAILED: {
    label: '执行失败',
    badgeClass: 'bg-red-500/15 text-red-300 border-red-500/35',
  },
  CANCELLED: {
    label: '已中止',
    badgeClass: 'bg-slate-800/80 text-slate-400 border-slate-700',
  },
  PAUSED: {
    label: '已暂停',
    badgeClass: 'bg-slate-800/80 text-slate-300 border-slate-700',
  },
  ARCHIVED: {
    label: '已归档',
    badgeClass: 'bg-slate-900 text-slate-500 border-slate-800',
  },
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
    <div className="surface-card rounded-2xl overflow-hidden flex flex-col h-[520px]">
      <div className="px-4 py-3 border-b border-slate-800/70 flex items-center justify-between text-xs">
        <span className="font-semibold text-slate-200">会话与活跃任务</span>
        <span className="font-mono text-slate-400">共 {sessions.length} 个</span>
      </div>
      {sessions.length === 0 ? (
        <div className="flex-1 flex items-center justify-center p-6 text-center text-xs text-slate-500">
          暂无活跃会话。在钉钉单聊发送消息，或在右侧直接输入指令即可开始。
        </div>
      ) : (
        <div className="divide-y divide-slate-800/60 flex-1 overflow-y-auto">
          {sessions.map((s) => {
            const latestRun = latestRunBySession.get(s.session_id);
            const displayStatus = latestRun?.status ?? s.status;
            const selected = selectedSessionId === s.session_id;
            const meta = STATUS_META[displayStatus] ?? {
              label: displayStatus,
              badgeClass: 'bg-slate-800 text-slate-300 border-slate-700',
            };

            return (
              <div
                key={s.session_id}
                onClick={() => onSelectSession(s.session_id)}
                className={`px-4 py-3.5 cursor-pointer flex items-center justify-between gap-2 transition-colors ${
                  selected
                    ? 'bg-emerald-500/10 border-l-2 border-l-emerald-400'
                    : 'hover:bg-slate-800/35 border-l-2 border-l-transparent'
                }`}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    {s.short_id_label && (
                      <span className="font-mono text-xs text-emerald-400">{s.short_id_label}</span>
                    )}
                    <span className="text-sm font-medium text-slate-100 truncate">{s.title}</span>
                  </div>
                  <div className="text-[11px] text-slate-500 font-mono truncate mt-0.5">
                    {s.session_id} {latestRun?.current_tier ? `· 档位 ${latestRun.current_tier}` : ''}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className={`px-2 py-0.5 rounded-full border text-[11px] ${meta.badgeClass}`}>
                    {meta.label}
                  </span>
                  {displayStatus === 'RUNNING' && (
                    <button
                      type="button"
                      title="停止当前任务"
                      onClick={(e) => {
                        e.stopPropagation();
                        onStopSession(s.session_id);
                      }}
                      className="p-1.5 rounded-lg bg-red-500/15 hover:bg-red-500/25 text-red-300 transition-colors"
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
