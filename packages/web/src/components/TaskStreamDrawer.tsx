import { useCallback, useEffect, useState } from 'react';
import { History, MessageSquare, Radio, RefreshCw, Send } from 'lucide-react';
import type { CanonicalBlock, FlightRecorderEntry, TaskRunStatus } from '@powerstation/shared';
import { apiRequest } from '../lib/api';

export interface TraceEventItem {
  tsMs: number;
  kind: string;
  summary: string;
}

interface HistoryMessageItem {
  id: number;
  session_id: string;
  run_id: string | null;
  turn_index: number;
  role: 'system' | 'user' | 'assistant' | 'tool';
  blocks_json: string;
  token_estimate: number;
  created_at_ms: number;
}

interface HistoryRunItem {
  run_id: string;
  session_id: string;
  trigger_source: string;
  status: TaskRunStatus;
  starting_tier: string | null;
  current_tier: string | null;
  error_code: string | null;
  error_message: string | null;
  started_at_ms: number;
  ended_at_ms: number | null;
}

interface SessionDetailResponse {
  messages: HistoryMessageItem[];
  runs: HistoryRunItem[];
  selectedRunId: string | null;
  flightEntries: FlightRecorderEntry[];
}

export interface TaskStreamDrawerProps {
  sessionId: string | null;
  traces: TraceEventItem[];
  refreshToken?: number;
  onInstructionSent: () => void;
}

type DrawerTab = 'messages' | 'runs' | 'live';

function parseBlocks(blocksJson: string): CanonicalBlock[] {
  try {
    const parsed = JSON.parse(blocksJson);
    return Array.isArray(parsed) ? (parsed as CanonicalBlock[]) : [];
  } catch {
    return [];
  }
}

function formatDuration(startMs: number, endMs: number | null): string {
  if (!endMs) return '运行中...';
  const diff = Math.max(0, endMs - startMs);
  if (diff < 1000) return `${diff}ms`;
  return `${(diff / 1000).toFixed(1)}s`;
}

function runStatusLabel(status: TaskRunStatus): string {
  switch (status) {
    case 'COMPLETED':
      return '已完成';
    case 'RUNNING':
      return '运行中';
    case 'WAITING_APPROVAL':
      return '待审批';
    case 'FAILED':
      return '执行失败';
    case 'CANCELLED':
      return '已中止';
    case 'INTERRUPTED':
      return '已中断';
    default:
      return status;
  }
}

function runStatusBadge(status: TaskRunStatus): string {
  switch (status) {
    case 'COMPLETED':
      return 'bg-emerald-950/70 text-emerald-300 border-emerald-800/70';
    case 'RUNNING':
      return 'bg-sky-950/70 text-sky-300 border-sky-800/70';
    case 'WAITING_APPROVAL':
      return 'bg-amber-950/70 text-amber-300 border-amber-800/70';
    case 'FAILED':
      return 'bg-red-950/70 text-red-300 border-red-800/70';
    default:
      return 'bg-slate-800/70 text-slate-300 border-slate-700/70';
  }
}

export function TaskStreamDrawer({
  sessionId,
  traces,
  refreshToken = 0,
  onInstructionSent,
}: TaskStreamDrawerProps) {
  const [activeTab, setActiveTab] = useState<DrawerTab>('messages');
  const [messages, setMessages] = useState<HistoryMessageItem[]>([]);
  const [runs, setRuns] = useState<HistoryRunItem[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [flightEntries, setFlightEntries] = useState<FlightRecorderEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);

  const loadDetail = useCallback(
    async (runId?: string) => {
      const target = sessionId ?? 'chat:main';
      setLoading(true);
      try {
        const qs = runId ? `?runId=${encodeURIComponent(runId)}` : '';
        const res = await apiRequest<SessionDetailResponse>(
          `/tasks/${encodeURIComponent(target)}${qs}`,
        );
        setMessages(res.data.messages);
        setRuns(res.data.runs);
        setSelectedRunId(res.data.selectedRunId);
        setFlightEntries(res.data.flightEntries);
      } catch {
        setMessages([]);
        setRuns([]);
        setSelectedRunId(null);
        setFlightEntries([]);
      } finally {
        setLoading(false);
      }
    },
    [sessionId],
  );

  useEffect(() => {
    void loadDetail();
  }, [loadDetail, refreshToken]);

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    const target = sessionId ?? 'chat:main';
    if (!input.trim()) return;
    setSending(true);
    try {
      await apiRequest(`/tasks/${encodeURIComponent(target)}/actions`, {
        method: 'POST',
        body: { action: 'send_instruction', text: input.trim() },
      });
      setInput('');
      onInstructionSent();
      void loadDetail();
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="surface-card rounded-2xl flex flex-col h-[520px] overflow-hidden">
      <div className="px-4 py-2.5 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-xs bg-slate-900/40">
        <div className="flex items-center gap-1.5">
          <span className="font-mono text-emerald-400 font-semibold">
            {sessionId ?? 'chat:main'}
          </span>
          <button
            type="button"
            onClick={() => void loadDetail(selectedRunId ?? undefined)}
            title="刷新会话历史"
            className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        <div className="inline-flex rounded-md border border-slate-700 bg-slate-950 p-0.5">
          <button
            type="button"
            onClick={() => setActiveTab('messages')}
            className={`px-2 py-1 rounded flex items-center gap-1 ${
              activeTab === 'messages' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <MessageSquare className="w-3 h-3" />
            历史对话 ({messages.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('runs')}
            className={`px-2 py-1 rounded flex items-center gap-1 ${
              activeTab === 'runs' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <History className="w-3 h-3" />
            执行记录 ({runs.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('live')}
            className={`px-2 py-1 rounded flex items-center gap-1 ${
              activeTab === 'live' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            <Radio className="w-3 h-3" />
            实时轨迹 ({traces.length})
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-2.5 text-xs">
        {activeTab === 'messages' && (
          <>
            {messages.length === 0 ? (
              <div className="text-slate-500 text-center py-12">暂无持久化历史对话记录</div>
            ) : (
              messages.map((m) => {
                const blocks = parseBlocks(m.blocks_json);
                const isUser = m.role === 'user';
                const isTool = m.role === 'tool';
                return (
                  <div
                    key={m.id}
                    className={`rounded-lg border px-3 py-2 ${
                      isUser
                        ? 'bg-emerald-950/35 border-emerald-800/60 ml-6'
                        : isTool
                          ? 'bg-slate-950/80 border-slate-800 font-mono text-[11px]'
                          : 'bg-slate-900/90 border-slate-700/80 mr-6'
                    }`}
                  >
                    <div className="flex items-center justify-between text-[10px] text-slate-400 mb-1">
                      <span className="font-semibold uppercase">
                        {isUser ? '用户' : isTool ? '工具返回' : m.role === 'assistant' ? '助手' : m.role}
                      </span>
                      <span>{new Date(m.created_at_ms).toLocaleString()}</span>
                    </div>
                    <div className="space-y-1.5 text-slate-100 whitespace-pre-wrap break-words">
                      {blocks.map((b, idx) => {
                        if (b.type === 'text') return <div key={idx}>{b.text}</div>;
                        if (b.type === 'tool_call') {
                          return (
                            <div
                              key={idx}
                              className="rounded bg-slate-950 border border-sky-900/70 px-2 py-1 font-mono text-[11px] text-sky-300"
                            >
                              🔧 调用工具 {b.toolName}({b.argsJson})
                            </div>
                          );
                        }
                        if (b.type === 'tool_result') {
                          return (
                            <div key={idx} className="text-slate-300">
                              <span className={b.isError ? 'text-red-400' : 'text-emerald-400'}>
                                [{b.toolName} {b.isError ? '失败' : '成功'}]
                              </span>{' '}
                              {b.content}
                            </div>
                          );
                        }
                        return (
                          <div key={idx} className="text-slate-400 font-mono text-[11px]">
                            [{b.type}]
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })
            )}
          </>
        )}

        {activeTab === 'runs' && (
          <div className="space-y-3">
            {runs.length === 0 ? (
              <div className="text-slate-500 text-center py-12">暂无历史执行记录</div>
            ) : (
              <>
                <div className="space-y-1.5">
                  {runs.map((r) => {
                    const active = r.run_id === selectedRunId;
                    return (
                      <button
                        key={r.run_id}
                        type="button"
                        onClick={() => void loadDetail(r.run_id)}
                        className={`w-full text-left rounded-lg border px-3 py-2 transition ${
                          active
                            ? 'border-emerald-600 bg-emerald-950/25'
                            : 'border-slate-800 bg-slate-950/60 hover:border-slate-700'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-slate-200 truncate">{r.run_id}</span>
                          <span className={`px-1.5 py-0.5 rounded border text-[10px] ${runStatusBadge(r.status)}`}>
                            {runStatusLabel(r.status)}
                          </span>
                        </div>
                        <div className="mt-1 flex items-center justify-between text-[10px] text-slate-400">
                          <span>
                            来源: {r.trigger_source} · 耗时: {formatDuration(r.started_at_ms, r.ended_at_ms)}
                          </span>
                          <span>{new Date(r.started_at_ms).toLocaleTimeString()}</span>
                        </div>
                        {r.error_message && (
                          <div className="mt-1 text-[11px] text-red-400 break-words">
                            {r.error_code ? `[${r.error_code}] ` : ''}
                            {r.error_message}
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>

                <div className="border-t border-slate-800 pt-2.5 space-y-1.5">
                  <div className="text-[11px] font-semibold text-slate-300">
                    黑匣子轨迹回放 ({selectedRunId ?? '未选择'} · {flightEntries.length} 条)
                  </div>
                  {flightEntries.length === 0 ? (
                    <div className="text-slate-500 text-[11px]">该次执行暂无黑匣子轨迹条目</div>
                  ) : (
                    flightEntries.map((entry) => (
                      <div
                        key={entry.seq}
                        className="rounded bg-slate-950/80 border border-slate-800/80 px-2.5 py-1.5 font-mono text-[11px]"
                      >
                        <div className="flex items-center justify-between text-[10px] text-slate-500 mb-0.5">
                          <span className="text-sky-400">
                            #{entry.seq} {entry.kind} ({entry.module_id})
                          </span>
                          <span>{new Date(entry.tsMs).toLocaleTimeString()}</span>
                        </div>
                        <div className="text-slate-200 whitespace-pre-wrap break-words">{entry.summary}</div>
                      </div>
                    ))
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {activeTab === 'live' && (
          <div className="space-y-2 font-mono">
            {traces.length === 0 ? (
              <div className="text-slate-500 text-center py-12">暂无实时轨迹事件</div>
            ) : (
              traces.map((t, i) => (
                <div key={i} className="rounded bg-slate-950/70 border border-slate-800/80 px-2.5 py-1.5">
                  <div className="flex items-center justify-between text-[10px] text-slate-500 mb-0.5">
                    <span className="text-sky-400">{t.kind}</span>
                    <span>{new Date(t.tsMs).toLocaleTimeString()}</span>
                  </div>
                  <div className="text-slate-200 whitespace-pre-wrap break-words">{t.summary}</div>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      <form onSubmit={(e) => void handleSend(e)} className="p-2.5 border-t border-slate-800 flex gap-2">
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="向当前会话发送指令..."
          className="flex-1 rounded-md bg-slate-950 border border-slate-700 px-3 py-1.5 text-xs text-slate-100"
        />
        <button
          type="submit"
          disabled={sending}
          className="px-3 py-1.5 rounded-md bg-emerald-700 hover:bg-emerald-600 disabled:opacity-50 text-xs font-medium text-white flex items-center gap-1"
        >
          <Send className="w-3.5 h-3.5" />
          发送
        </button>
      </form>
    </div>
  );
}
