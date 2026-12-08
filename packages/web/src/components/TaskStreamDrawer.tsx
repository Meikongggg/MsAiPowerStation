import { useState } from 'react';
import { Send } from 'lucide-react';
import { apiRequest } from '../lib/api';

export interface TraceEventItem {
  tsMs: number;
  kind: string;
  summary: string;
}

export interface TaskStreamDrawerProps {
  sessionId: string | null;
  traces: TraceEventItem[];
  onInstructionSent: () => void;
}

export function TaskStreamDrawer({
  sessionId,
  traces,
  onInstructionSent,
}: TaskStreamDrawerProps) {
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);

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
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/50 flex flex-col h-[460px]">
      <div className="px-4 py-2.5 border-b border-slate-800 flex items-center justify-between text-xs">
        <span className="font-semibold text-slate-200">
          实时轨迹围观 · <span className="font-mono text-emerald-400">{sessionId ?? 'chat:main'}</span>
        </span>
        <span className="text-slate-500">{traces.length} 条事件</span>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-2 font-mono text-xs">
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
