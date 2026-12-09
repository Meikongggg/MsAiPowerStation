import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, History, MessageSquare, Radio, RefreshCw, Send } from 'lucide-react';
import type { CanonicalBlock, FlightRecorderEntry, TaskRunStatus } from '@powerstation/shared';
import { apiRequest } from '../lib/api';
import { SegmentedTabs } from './ui/Controls';
import { useToast } from './ui/Toast';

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

function isLongText(text: string, maxChars = 220, maxLines = 4): boolean {
  return text.length > maxChars || text.split('\n').length > maxLines;
}

export function TaskStreamDrawer({
  sessionId,
  traces,
  refreshToken = 0,
  onInstructionSent,
}: TaskStreamDrawerProps) {
  const toast = useToast();
  const [activeTab, setActiveTab] = useState<DrawerTab>('messages');
  const [messages, setMessages] = useState<HistoryMessageItem[]>([]);
  const [runs, setRuns] = useState<HistoryRunItem[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [flightEntries, setFlightEntries] = useState<FlightRecorderEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [showScrollBtn, setShowScrollBtn] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stickToBottomRef.current = true;
    setShowScrollBtn(false);
  }, []);

  const loadDetail = useCallback(
    async (runId?: string) => {
      const target = sessionId ?? 'chat:main';
      setLoading(true);
      setLoadError(null);
      try {
        const qs = runId ? `?runId=${encodeURIComponent(runId)}` : '';
        const res = await apiRequest<SessionDetailResponse>(
          `/tasks/${encodeURIComponent(target)}${qs}`,
        );
        setMessages(res.data.messages);
        setRuns(res.data.runs);
        setSelectedRunId(res.data.selectedRunId);
        setFlightEntries(res.data.flightEntries);
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [sessionId],
  );

  useEffect(() => {
    stickToBottomRef.current = true;
    void loadDetail();
  }, [loadDetail, refreshToken]);

  // 切换会话或新消息/实时轨迹到达时，若处于底部则自动滚底
  useEffect(() => {
    if ((activeTab === 'messages' || activeTab === 'live') && stickToBottomRef.current) {
      const raf = window.requestAnimationFrame(scrollToBottom);
      return () => window.cancelAnimationFrame(raf);
    }
    return undefined;
  }, [activeTab, messages.length, traces.length, sessionId, scrollToBottom]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distFromBottom < 48;
    stickToBottomRef.current = nearBottom;
    setShowScrollBtn(!nearBottom && (activeTab === 'messages' || activeTab === 'live'));
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    const target = sessionId ?? 'chat:main';
    const trimmed = input.trim();
    if (!trimmed) return;
    setSending(true);
    try {
      await apiRequest(`/tasks/${encodeURIComponent(target)}/actions`, {
        method: 'POST',
        body: { action: 'send_instruction', text: trimmed },
      });
      setInput('');
      stickToBottomRef.current = true;
      onInstructionSent();
      void loadDetail();
      toast.success('指令已发送至会话', target);
    } catch (err) {
      toast.error('发送指令失败', err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="surface-card rounded-2xl flex flex-col h-[520px] lg:h-full overflow-hidden relative">
      <div className="px-4 py-2.5 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-xs bg-slate-900/40 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="font-mono text-emerald-400 font-semibold truncate">
            {sessionId ?? 'chat:main'}
          </span>
          <button
            type="button"
            onClick={() => void loadDetail(selectedRunId ?? undefined)}
            title="刷新会话历史"
            aria-label="刷新会话历史"
            className="p-1 rounded hover:bg-slate-800 text-slate-400 hover:text-slate-200 shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        <SegmentedTabs
          size="sm"
          value={activeTab}
          onChange={setActiveTab}
          options={[
            {
              id: 'messages',
              label: '历史对话',
              badge: messages.length,
              icon: <MessageSquare className="w-3 h-3" />,
            },
            {
              id: 'runs',
              label: '执行记录',
              badge: runs.length,
              icon: <History className="w-3 h-3" />,
            },
            {
              id: 'live',
              label: '实时轨迹',
              badge: traces.length,
              icon: <Radio className="w-3 h-3" />,
            },
          ]}
        />
      </div>

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto p-3.5 space-y-2.5 text-xs relative"
      >
        {loadError && (
          <div className="rounded-xl border border-red-500/40 bg-red-950/35 px-3 py-2 flex items-center justify-between gap-2 text-red-200">
            <span>加载会话详情失败：{loadError}</span>
            <button
              type="button"
              onClick={() => void loadDetail(selectedRunId ?? undefined)}
              className="px-2 py-0.5 rounded bg-red-900/70 hover:bg-red-800 whitespace-nowrap"
            >
              重试
            </button>
          </div>
        )}

        {activeTab === 'messages' && (
          <>
            {messages.length === 0 && !loadError ? (
              <div className="text-slate-400 text-center py-12">暂无持久化历史对话记录</div>
            ) : (
              messages.map((m) => {
                const blocks = parseBlocks(m.blocks_json);
                const isUser = m.role === 'user';
                const isTool = m.role === 'tool';
                return (
                  <div
                    key={m.id}
                    className={`rounded-xl border px-3 py-2.5 ${
                      isUser
                        ? 'bg-emerald-950/35 border-emerald-800/60 ml-6'
                        : isTool
                          ? 'bg-slate-950/80 border-slate-800 font-mono text-[11px]'
                          : 'bg-slate-900/90 border-slate-700/80 mr-6'
                    }`}
                  >
                    <div className="flex items-center justify-between text-[11px] text-slate-400 mb-1">
                      <span className="font-semibold">
                        {isUser ? '用户' : isTool ? '工具返回' : m.role === 'assistant' ? '助手' : m.role}
                      </span>
                      <span className="font-mono tabular-nums">
                        {new Date(m.created_at_ms).toLocaleString()}
                      </span>
                    </div>
                    <div className="space-y-1.5 text-slate-100 whitespace-pre-wrap break-words leading-relaxed">
                      {blocks.map((b, idx) => {
                        if (b.type === 'text') return <div key={idx}>{b.text}</div>;
                        if (b.type === 'tool_call') {
                          const longArgs = b.argsJson.length > 120;
                          return longArgs ? (
                            <details
                              key={idx}
                              className="rounded-lg bg-slate-950 border border-sky-900/70 px-2.5 py-1.5 font-mono text-[11px] text-sky-300"
                            >
                              <summary className="cursor-pointer select-none">
                                🔧 调用工具 {b.toolName}（展开参数 · {b.argsJson.length} 字符）
                              </summary>
                              <pre className="mt-1.5 text-slate-300 whitespace-pre-wrap break-all">
                                {b.argsJson}
                              </pre>
                            </details>
                          ) : (
                            <div
                              key={idx}
                              className="rounded-lg bg-slate-950 border border-sky-900/70 px-2.5 py-1.5 font-mono text-[11px] text-sky-300"
                            >
                              🔧 调用工具 {b.toolName}({b.argsJson})
                            </div>
                          );
                        }
                        if (b.type === 'tool_result') {
                          const longRes = isLongText(b.content);
                          return longRes ? (
                            <details key={idx} className="text-slate-300">
                              <summary className="cursor-pointer select-none">
                                <span className={b.isError ? 'text-red-400' : 'text-emerald-400'}>
                                  [{b.toolName} {b.isError ? '失败' : '成功'}]
                                </span>{' '}
                                {b.content.slice(0, 90)}...（点击展开）
                              </summary>
                              <pre className="mt-1.5 rounded bg-slate-950/90 p-2 text-slate-300 whitespace-pre-wrap break-words">
                                {b.content}
                              </pre>
                            </details>
                          ) : (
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
              <div className="text-slate-400 text-center py-12">暂无历史执行记录</div>
            ) : (
              <>
                <div className="space-y-1.5">
                  {runs.map((r) => {
                    const active = r.run_id === selectedRunId;
                    const errText = `${r.error_code ? `[${r.error_code}] ` : ''}${r.error_message ?? ''}`;
                    return (
                      <div
                        key={r.run_id}
                        className={`rounded-xl border px-3 py-2.5 transition ${
                          active
                            ? 'border-emerald-600 bg-emerald-950/25'
                            : 'border-slate-800 bg-slate-950/60 hover:border-slate-700'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => void loadDetail(r.run_id)}
                          className="w-full text-left"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-slate-200 truncate">{r.run_id}</span>
                            <span className={`px-1.5 py-0.5 rounded border text-[10px] whitespace-nowrap ${runStatusBadge(r.status)}`}>
                              {runStatusLabel(r.status)}
                            </span>
                          </div>
                          <div className="mt-1 flex items-center justify-between text-[11px] text-slate-400 font-mono tabular-nums">
                            <span>
                              来源: {r.trigger_source} · 耗时: {formatDuration(r.started_at_ms, r.ended_at_ms)}
                            </span>
                            <span>{new Date(r.started_at_ms).toLocaleTimeString()}</span>
                          </div>
                        </button>
                        {r.error_message && (
                          isLongText(errText, 140, 3) ? (
                            <details className="mt-1.5 text-[11px] text-red-300">
                              <summary className="cursor-pointer select-none truncate">
                                失败详情：{errText.slice(0, 80)}...
                              </summary>
                              <pre className="mt-1 rounded bg-red-950/40 p-2 whitespace-pre-wrap break-words font-mono">
                                {errText}
                              </pre>
                            </details>
                          ) : (
                            <div className="mt-1 text-[11px] text-red-400 break-words">{errText}</div>
                          )
                        )}
                      </div>
                    );
                  })}
                </div>

                <div className="border-t border-slate-800 pt-2.5 space-y-1.5">
                  <div className="text-[11px] font-semibold text-slate-300">
                    黑匣子轨迹回放 ({selectedRunId ?? '未选择'} · {flightEntries.length} 条)
                  </div>
                  {flightEntries.length === 0 ? (
                    <div className="text-slate-400 text-[11px]">该次执行暂无黑匣子轨迹条目</div>
                  ) : (
                    flightEntries.map((entry) => (
                      <div
                        key={entry.seq}
                        className="rounded-lg bg-slate-950/80 border border-slate-800/80 px-2.5 py-1.5 font-mono text-[11px]"
                      >
                        <div className="flex items-center justify-between text-[10px] text-slate-400 mb-0.5 tabular-nums">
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
              <div className="text-slate-400 text-center py-12">暂无实时轨迹事件</div>
            ) : (
              traces.map((t, i) => (
                <div key={i} className="rounded-lg bg-slate-950/70 border border-slate-800/80 px-2.5 py-1.5">
                  <div className="flex items-center justify-between text-[10px] text-slate-400 mb-0.5 tabular-nums">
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

      {showScrollBtn && (
        <button
          type="button"
          onClick={scrollToBottom}
          className="absolute right-4 bottom-16 z-10 px-2.5 py-1 rounded-full bg-slate-800/95 hover:bg-slate-700 border border-slate-600/70 text-[11px] text-slate-100 shadow-lg inline-flex items-center gap-1 transition-colors"
        >
          <ArrowDown className="w-3 h-3 text-emerald-400" />
          回到最新
        </button>
      )}

      <form onSubmit={(e) => void handleSend(e)} className="p-2.5 border-t border-slate-800 flex gap-2 shrink-0">
        <input
          type="text"
          aria-label="向当前会话发送指令"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="向当前会话发送指令..."
          className="flex-1 rounded-lg bg-slate-950 border border-slate-700 px-3 py-1.5 text-xs text-slate-100"
        />
        <button
          type="submit"
          disabled={sending || !input.trim()}
          className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white inline-flex items-center gap-1 whitespace-nowrap transition-colors"
        >
          <Send className="w-3.5 h-3.5" />
          {sending ? '发送中' : '发送'}
        </button>
      </form>
    </div>
  );
}
