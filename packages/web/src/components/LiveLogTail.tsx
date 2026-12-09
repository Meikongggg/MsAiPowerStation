import { useEffect, useState } from 'react';
import { Bug, ChevronDown, ChevronRight, Pause, Play, Trash2 } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { useToast } from './ui/Toast';

interface LogLine {
  tsMs: number;
  level: string;
  trace_id: string;
  module_id: string;
  msg: string;
  data?: Record<string, unknown>;
}

export interface LiveLogTailProps {
  /** 是否默认折叠为单行预览条（用于「实时指挥」页签，展开时才建连拉流） */
  collapsible?: boolean;
}

function formatCountdown(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function LiveLogTail({ collapsible = false }: LiveLogTailProps) {
  const toast = useToast();
  const [expanded, setExpanded] = useState(!collapsible);
  const [lines, setLines] = useState<LogLine[]>([]);
  const [paused, setPaused] = useState(false);
  const [streamState, setStreamState] = useState<'connecting' | 'connected' | 'reconnecting' | 'paused'>(
    collapsible ? 'paused' : 'connecting',
  );
  const [moduleFilter, setModuleFilter] = useState('');
  const [levelFilter, setLevelFilter] = useState('');
  const [debugBusy, setDebugBusy] = useState(false);
  const [activeDebug, setActiveDebug] = useState<{ moduleId: string; expiresAtMs: number } | null>(null);
  const [debugRemainingSec, setDebugRemainingSec] = useState(0);

  useEffect(() => {
    if (!expanded || paused || typeof EventSource === 'undefined') {
      setStreamState('paused');
      return;
    }
    setStreamState('connecting');
    const params = new URLSearchParams();
    if (moduleFilter.trim()) params.set('module', moduleFilter.trim());
    if (levelFilter) params.set('level', levelFilter);
    const qs = params.toString();
    const es = new EventSource(`/api/admin/v1/logs/stream${qs ? `?${qs}` : ''}`, {
      withCredentials: true,
    });

    es.onopen = () => setStreamState('connected');
    es.onerror = () => setStreamState('reconnecting');
    es.addEventListener('log', (ev) => {
      try {
        const rec = JSON.parse((ev as MessageEvent).data) as LogLine;
        setLines((prev) => [...prev.slice(-1999), rec]);
      } catch {
        // ignore malformed log line
      }
    });

    return () => {
      es.close();
    };
  }, [expanded, paused, moduleFilter, levelFilter]);

  useEffect(() => {
    if (!activeDebug) {
      setDebugRemainingSec(0);
      return;
    }
    const tick = () => {
      const rem = Math.max(0, Math.ceil((activeDebug.expiresAtMs - Date.now()) / 1000));
      setDebugRemainingSec(rem);
      if (rem === 0) setActiveDebug(null);
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [activeDebug]);

  const debugTarget = moduleFilter.trim() || 'channel-dingtalk';

  const enableDebug = async () => {
    setDebugBusy(true);
    try {
      await apiRequest('/logs/debug', {
        method: 'POST',
        body: { moduleId: debugTarget, ttlSec: 900 },
      });
      setActiveDebug({ moduleId: debugTarget, expiresAtMs: Date.now() + 900_000 });
      toast.success(`已为 ${debugTarget} 开启 15 分钟调试日志`, '到期后将自动恢复 info 级别。');
    } catch (err) {
      toast.error('开启调试模式失败', err instanceof Error ? err.message : String(err));
    } finally {
      setDebugBusy(false);
    }
  };

  const stateMeta =
    streamState === 'connected'
      ? { label: '实时连接中', dot: 'bg-emerald-400 animate-pulse', text: 'text-emerald-300' }
      : streamState === 'reconnecting'
        ? { label: '通道重连中', dot: 'bg-amber-400', text: 'text-amber-300' }
        : streamState === 'connecting'
          ? { label: '连接中...', dot: 'bg-sky-400', text: 'text-sky-300' }
          : { label: expanded ? '已暂停' : '已折叠（未建连）', dot: 'bg-slate-500', text: 'text-slate-400' };

  const latestLine = lines[lines.length - 1];

  return (
    <div className="surface-card rounded-2xl overflow-hidden">
      <div className="px-4 py-2.5 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-xs bg-slate-900/40">
        <div className="flex items-center gap-2.5 min-w-0">
          {collapsible ? (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
              className="inline-flex items-center gap-1.5 font-semibold text-slate-200 hover:text-white whitespace-nowrap"
            >
              {expanded ? <ChevronDown className="w-4 h-4 text-emerald-400" /> : <ChevronRight className="w-4 h-4 text-slate-400" />}
              实时脱敏日志流
            </button>
          ) : (
            <span className="font-semibold text-slate-200 whitespace-nowrap">实时脱敏日志流</span>
          )}

          <span className={`inline-flex items-center gap-1.5 text-[11px] whitespace-nowrap ${stateMeta.text}`}>
            <span className={`w-1.5 h-1.5 rounded-full ${stateMeta.dot}`} />
            {stateMeta.label}
          </span>

          {activeDebug && debugRemainingSec > 0 && (
            <span className="px-2 py-0.5 rounded-full bg-amber-950/70 border border-amber-500/40 text-[11px] font-mono tabular-nums text-amber-200 whitespace-nowrap">
              调试中: {activeDebug.moduleId} ({formatCountdown(debugRemainingSec)})
            </span>
          )}

          {!expanded && latestLine && (
            <span className="hidden md:inline font-mono text-[11px] text-slate-400 truncate max-w-md">
              [{latestLine.module_id}] {latestLine.msg}
            </span>
          )}
        </div>

        {expanded && (
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              aria-label="按模块名称筛选日志"
              value={moduleFilter}
              onChange={(e) => setModuleFilter(e.target.value)}
              placeholder="模块筛选（默认 channel-dingtalk）"
              className="rounded-lg bg-slate-950/90 border border-slate-700/80 px-2.5 py-1 text-xs text-slate-200 w-48 focus:outline-none focus:border-emerald-500/60"
            />
            <select
              aria-label="按日志级别筛选"
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.target.value)}
              className="rounded-lg bg-slate-950/90 border border-slate-700/80 px-2.5 py-1 text-xs text-slate-200"
            >
              <option value="">全部级别</option>
              <option value="debug">调试 (debug)</option>
              <option value="info">信息 (info)</option>
              <option value="warn">警告 (warn)</option>
              <option value="error">错误 (error)</option>
            </select>
            <button
              type="button"
              disabled={debugBusy}
              onClick={() => void enableDebug()}
              className="px-2.5 py-1 rounded-lg bg-slate-800/80 hover:bg-slate-700/80 disabled:opacity-50 text-amber-300 inline-flex items-center gap-1 whitespace-nowrap transition-colors"
              title={`为 ${debugTarget} 开启 15 分钟调试日志`}
            >
              <Bug className="w-3 h-3" />
              调试 {debugTarget} (15m)
            </button>
            <button
              type="button"
              onClick={() => setPaused((p) => !p)}
              className="px-2.5 py-1 rounded-lg bg-slate-800/80 hover:bg-slate-700/80 text-slate-200 inline-flex items-center gap-1 whitespace-nowrap transition-colors"
            >
              {paused ? <Play className="w-3 h-3" /> : <Pause className="w-3 h-3" />}
              {paused ? '恢复' : '暂停'}
            </button>
            <button
              type="button"
              onClick={() => setLines([])}
              title="清空当前日志视图"
              aria-label="清空当前日志视图"
              className="px-2 py-1 rounded-lg bg-slate-800/80 hover:bg-slate-700/80 text-slate-400 hover:text-slate-200 transition-colors"
            >
              <Trash2 className="w-3 h-3" />
            </button>
          </div>
        )}
      </div>

      {expanded && (
        <div className="h-56 overflow-y-auto p-3 font-mono text-[11px] bg-slate-950/85 space-y-1">
          {lines.length === 0 ? (
            <div className="text-slate-400">
              {streamState === 'reconnecting'
                ? '日志流已断开，正在尝试自动重连...'
                : paused
                  ? '日志流已暂停，点击「恢复」继续接收。'
                  : '实时日志通道已就绪，等待新日志输出...'}
            </div>
          ) : (
            lines.map((l, idx) => (
              <div key={idx} className="flex gap-2 leading-relaxed">
                <span className="text-slate-400 shrink-0 tabular-nums">
                  {new Date(l.tsMs).toLocaleTimeString()}
                </span>
                <span
                  className={`shrink-0 uppercase ${
                    l.level === 'error'
                      ? 'text-red-400'
                      : l.level === 'warn'
                        ? 'text-amber-400'
                        : l.level === 'debug'
                          ? 'text-purple-400'
                          : 'text-emerald-400'
                  }`}
                >
                  {l.level}
                </span>
                <span className="text-sky-400 shrink-0">[{l.module_id}]</span>
                <span className="text-slate-200 break-all">
                  {l.msg}
                  {l.data && Object.keys(l.data).length > 0 && (
                    <span className="text-slate-400 ml-2">{JSON.stringify(l.data)}</span>
                  )}
                </span>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
