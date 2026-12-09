import { useEffect, useState } from 'react';
import { Bug, Pause, Play, Trash2 } from 'lucide-react';
import { apiRequest } from '../lib/api';

interface LogLine {
  tsMs: number;
  level: string;
  trace_id: string;
  module_id: string;
  msg: string;
  data?: Record<string, unknown>;
}

export function LiveLogTail() {
  const [lines, setLines] = useState<LogLine[]>([]);
  const [paused, setPaused] = useState(false);
  const [moduleFilter, setModuleFilter] = useState('');
  const [levelFilter, setLevelFilter] = useState('');

  useEffect(() => {
    if (paused || typeof EventSource === 'undefined') return;
    const params = new URLSearchParams();
    if (moduleFilter) params.set('module', moduleFilter);
    if (levelFilter) params.set('level', levelFilter);
    const qs = params.toString();
    const es = new EventSource(`/api/admin/v1/logs/stream${qs ? `?${qs}` : ''}`, {
      withCredentials: true,
    });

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
  }, [paused, moduleFilter, levelFilter]);

  const enableDebug = async () => {
    const mod = moduleFilter.trim() || 'channel-dingtalk';
    await apiRequest('/logs/debug', {
      method: 'POST',
      body: { moduleId: mod, ttlSec: 900 },
    });
  };

  return (
    <div className="surface-card rounded-2xl overflow-hidden">
      <div className="px-4 py-2.5 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-xs bg-slate-900/40">
        <span className="font-semibold text-slate-200">实时脱敏日志流</span>
        <div className="flex items-center gap-2">
          <input
            type="text"
            value={moduleFilter}
            onChange={(e) => setModuleFilter(e.target.value)}
            placeholder="按模块名称筛选"
            className="rounded-lg bg-slate-950/90 border border-slate-700/80 px-2.5 py-1 text-xs text-slate-200 w-36 focus:outline-none focus:border-emerald-500/60"
          />
          <select
            value={levelFilter}
            onChange={(e) => setLevelFilter(e.target.value)}
            className="rounded-lg bg-slate-950/90 border border-slate-700/80 px-2 py-1 text-xs text-slate-200"
          >
            <option value="">全部级别</option>
            <option value="debug">调试 (debug)</option>
            <option value="info">信息 (info)</option>
            <option value="warn">警告 (warn)</option>
            <option value="error">错误 (error)</option>
          </select>
          <button
            type="button"
            onClick={() => void enableDebug()}
            className="px-2.5 py-1 rounded-lg bg-slate-800/80 hover:bg-slate-700/80 text-amber-300 flex items-center gap-1 transition-colors"
            title="为指定模块开启 15 分钟调试日志"
          >
            <Bug className="w-3 h-3" />
            15 分钟调试模式
          </button>
          <button
            type="button"
            onClick={() => setPaused((p) => !p)}
            className="px-2.5 py-1 rounded-lg bg-slate-800/80 hover:bg-slate-700/80 text-slate-200 flex items-center gap-1 transition-colors"
          >
            {paused ? <Play className="w-3 h-3" /> : <Pause className="w-3 h-3" />}
            {paused ? '恢复' : '暂停'}
          </button>
          <button
            type="button"
            onClick={() => setLines([])}
            title="清空当前日志视图"
            className="px-2 py-1 rounded-lg bg-slate-800/80 hover:bg-slate-700/80 text-slate-400 hover:text-slate-200 transition-colors"
          >
            <Trash2 className="w-3 h-3" />
          </button>
        </div>
      </div>

      <div className="h-48 overflow-y-auto p-3 font-mono text-[11px] bg-slate-950/80 space-y-1">
        {lines.length === 0 ? (
          <div className="text-slate-600">等待脱敏日志流...</div>
        ) : (
          lines.map((l, idx) => (
            <div key={idx} className="flex gap-2 leading-relaxed">
              <span className="text-slate-600 shrink-0">{new Date(l.tsMs).toLocaleTimeString()}</span>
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
    </div>
  );
}
