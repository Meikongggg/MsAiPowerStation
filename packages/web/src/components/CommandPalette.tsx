import { useEffect, useMemo, useState } from 'react';
import { Activity, BarChart3, OctagonAlert, Search, Settings2, Terminal } from 'lucide-react';
import type { MainScreenId } from './layout/AppShell';

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onNavigate: (screen: MainScreenId) => void;
  onKillSwitch: () => void;
}

interface CommandItem {
  id: string;
  label: string;
  hint: string;
  icon: typeof Activity;
  action: () => void;
}

export function CommandPalette({
  open,
  onClose,
  onNavigate,
  onKillSwitch,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const commands = useMemo<CommandItem[]>(
    () => [
      {
        id: 'nav-live',
        label: '前往：实时指挥中心',
        hint: '查看活跃会话、历史对话、审批队列与实时日志',
        icon: Activity,
        action: () => onNavigate('live-ops'),
      },
      {
        id: 'nav-analytics',
        label: '前往：额度与账单看板',
        hint: '查看双 Pro 订阅池调用与原厂 API 成本',
        icon: BarChart3,
        action: () => onNavigate('analytics'),
      },
      {
        id: 'nav-integrations',
        label: '前往：集成与动态配置',
        hint: '配置钉钉、大模型密钥、模块启停与一键诊断',
        icon: Settings2,
        action: () => onNavigate('integrations'),
      },
      {
        id: 'nav-logs',
        label: '前往：日志排障与技能',
        hint: '脱敏实时日志流与限时调试模式',
        icon: Terminal,
        action: () => onNavigate('logs-skills'),
      },
      {
        id: 'act-kill',
        label: '操作：切换全局急停开关',
        hint: '立即中止全部任务或解除急停状态',
        icon: OctagonAlert,
        action: onKillSwitch,
      },
    ],
    [onNavigate, onKillSwitch],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter(
      (c) => c.label.toLowerCase().includes(q) || c.hint.toLowerCase().includes(q),
    );
  }, [commands, query]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[14vh] bg-black/70 backdrop-blur-sm px-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-2xl border border-slate-700/70 bg-[#0d121f]/95 shadow-2xl overflow-hidden animate-fade-in"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 px-4 py-3 border-b border-slate-800/80">
          <Search className="w-4 h-4 text-slate-400" />
          <input
            autoFocus
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="输入页面名称或快捷指令..."
            className="flex-1 bg-transparent text-sm text-slate-100 placeholder:text-slate-500 outline-none"
          />
          <kbd className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-slate-800 text-slate-400 border border-slate-700">
            ESC
          </kbd>
        </div>

        <div className="p-2 max-h-72 overflow-y-auto space-y-1">
          {filtered.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-500">未找到匹配的快捷操作</div>
          ) : (
            filtered.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    item.action();
                    onClose();
                  }}
                  className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-left hover:bg-emerald-500/10 hover:text-emerald-200 transition-colors group"
                >
                  <div className="p-1.5 rounded-lg bg-slate-800/80 text-slate-300 group-hover:bg-emerald-500/20 group-hover:text-emerald-300 transition-colors">
                    <Icon className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-slate-100">{item.label}</div>
                    <div className="text-xs text-slate-400 truncate">{item.hint}</div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
