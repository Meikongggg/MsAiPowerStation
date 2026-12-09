import { useMemo, useState } from 'react';
import { Square } from 'lucide-react';
import { ConfirmDialog } from './ConfirmDialog';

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

const STATUS_PRIORITY: Record<string, number> = {
  WAITING_APPROVAL: 0,
  INTERRUPTED: 1,
  RUNNING: 2,
  ACTIVE: 3,
  PAUSED: 4,
  FAILED: 5,
  COMPLETED: 6,
  CANCELLED: 7,
  ARCHIVED: 8,
};

const STATUS_META: Record<string, { label: string; badgeClass: string; dotClass?: string }> = {
  WAITING_APPROVAL: {
    label: '待审批',
    badgeClass: 'bg-amber-500/15 text-amber-300 border-amber-500/35',
    dotClass: 'bg-amber-400 animate-pulse',
  },
  INTERRUPTED: {
    label: '已中断',
    badgeClass: 'bg-orange-500/15 text-orange-300 border-orange-500/35',
    dotClass: 'bg-orange-400',
  },
  RUNNING: {
    label: '运行中',
    badgeClass: 'bg-sky-500/15 text-sky-300 border-sky-500/35',
    dotClass: 'bg-sky-400 animate-pulse',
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
    badgeClass: 'bg-slate-800/80 text-slate-300 border-slate-700',
  },
  PAUSED: {
    label: '已暂停',
    badgeClass: 'bg-slate-800/80 text-slate-300 border-slate-700',
  },
  ARCHIVED: {
    label: '已归档',
    badgeClass: 'bg-slate-900 text-slate-400 border-slate-800',
  },
};

function formatRelativeTime(tsMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

export function TaskTable({
  sessions,
  runs,
  selectedSessionId,
  onSelectSession,
  onStopSession,
}: TaskTableProps) {
  const [confirmStopId, setConfirmStopId] = useState<string | null>(null);

  const latestRunBySession = useMemo(() => {
    const map = new Map<string, TaskRunSummary>();
    for (const r of runs) {
      if (!map.has(r.session_id)) {
        map.set(r.session_id, r);
      }
    }
    return map;
  }, [runs]);

  const sortedSessions = useMemo(() => {
    return [...sessions].sort((a, b) => {
      const statusA = latestRunBySession.get(a.session_id)?.status ?? a.status;
      const statusB = latestRunBySession.get(b.session_id)?.status ?? b.status;
      const priA = STATUS_PRIORITY[statusA] ?? 9;
      const priB = STATUS_PRIORITY[statusB] ?? 9;
      if (priA !== priB) return priA - priB;
      return b.updated_at_ms - a.updated_at_ms;
    });
  }, [sessions, latestRunBySession]);

  return (
    <div className="surface-card rounded-2xl overflow-hidden flex flex-col h-[460px] lg:h-full">
      <div className="px-4 py-3 border-b border-slate-800/70 flex items-center justify-between text-xs shrink-0">
        <span className="font-semibold text-slate-200">会话与活跃任务</span>
        <span className="font-mono tabular-nums text-slate-400">共 {sessions.length} 个</span>
      </div>
      {sortedSessions.length === 0 ? (
        <div className="flex-1 flex items-center justify-center p-6 text-center text-xs text-slate-400">
          暂无活跃会话。在钉钉单聊发送消息，或在右侧直接输入指令即可开始。
        </div>
      ) : (
        <div className="divide-y divide-slate-800/60 flex-1 overflow-y-auto">
          {sortedSessions.map((s) => {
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
                className={`px-4 py-3 flex items-center justify-between gap-2 transition-colors ${
                  selected
                    ? 'bg-emerald-500/10 border-l-2 border-l-emerald-400'
                    : 'hover:bg-slate-800/35 border-l-2 border-l-transparent'
                }`}
              >
                <button
                  type="button"
                  onClick={() => onSelectSession(s.session_id)}
                  aria-current={selected ? 'true' : undefined}
                  className="min-w-0 flex-1 text-left"
                >
                  <div className="flex items-center gap-2">
                    {meta.dotClass && <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${meta.dotClass}`} />}
                    {s.short_id_label && (
                      <span className="font-mono text-xs text-emerald-400 shrink-0">{s.short_id_label}</span>
                    )}
                    <span className="text-sm font-medium text-slate-100 truncate">{s.title}</span>
                  </div>
                  <div className="text-[11px] text-slate-400 font-mono truncate mt-0.5 tabular-nums">
                    {s.session_id}
                    {latestRun?.current_tier ? ` · 档位 ${latestRun.current_tier}` : ''}
                    {` · ${formatRelativeTime(s.updated_at_ms)}`}
                  </div>
                </button>
                <div className="flex items-center gap-2 shrink-0">
                  <span className={`px-2 py-0.5 rounded-full border text-[11px] whitespace-nowrap ${meta.badgeClass}`}>
                    {meta.label}
                  </span>
                  {displayStatus === 'RUNNING' && (
                    <button
                      type="button"
                      title="停止当前任务"
                      aria-label={`停止会话 ${s.title}`}
                      onClick={() => setConfirmStopId(s.session_id)}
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

      <ConfirmDialog
        open={confirmStopId !== null}
        title="确认中止当前运行中的任务？"
        description={`将向会话 ${confirmStopId ?? ''} 发送中止指令并终止当前活跃子进程。`}
        confirmLabel="确认中止"
        danger
        onConfirm={() => {
          const target = confirmStopId;
          setConfirmStopId(null);
          if (target) onStopSession(target);
        }}
        onCancel={() => setConfirmStopId(null)}
      />
    </div>
  );
}
