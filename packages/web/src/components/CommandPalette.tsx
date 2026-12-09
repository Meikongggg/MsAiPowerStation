import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  BarChart3,
  CornerDownLeft,
  OctagonAlert,
  Search,
  Settings2,
  Terminal,
} from 'lucide-react';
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
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setActiveIndex(0);
    }
  }, [open]);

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
        hint: '实时日志、诊断包、Skills 与安全排障工具箱',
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

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((prev) => (filtered.length > 0 ? (prev + 1) % filtered.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((prev) =>
          filtered.length > 0 ? (prev - 1 + filtered.length) % filtered.length : 0,
        );
      } else if (e.key === 'Enter' && filtered.length > 0) {
        const target = filtered[activeIndex];
        if (target) {
          e.preventDefault();
          target.action();
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose, filtered, activeIndex]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[14vh] bg-black/70 backdrop-blur-sm px-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="快捷指令面板"
        className="w-full max-w-lg rounded-2xl border border-slate-700/70 bg-[#0d121f]/95 shadow-2xl overflow-hidden animate-fade-in"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 px-4 py-3 border-b border-slate-800/80">
          <Search className="w-4 h-4 text-slate-400 shrink-0" />
          <input
            autoFocus
            type="text"
            aria-label="搜索页面或快捷指令"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="输入页面名称或快捷指令（↑↓ 选择，Enter 执行）..."
            className="flex-1 bg-transparent text-sm text-slate-100 placeholder:text-slate-400 outline-none"
          />
          <kbd className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-slate-800 text-slate-300 border border-slate-700">
            ESC
          </kbd>
        </div>

        <div className="p-2 max-h-80 overflow-y-auto space-y-1">
          {filtered.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-400">未找到匹配的快捷操作</div>
          ) : (
            filtered.map((item, idx) => {
              const Icon = item.icon;
              const active = idx === activeIndex;
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => {
                    item.action();
                    onClose();
                  }}
                  className={`w-full flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl text-left transition-colors ${
                    active
                      ? 'bg-emerald-500/15 text-emerald-100 border border-emerald-500/30'
                      : 'border border-transparent hover:bg-slate-800/60 text-slate-200'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div
                      className={`p-1.5 rounded-lg shrink-0 transition-colors ${
                        active ? 'bg-emerald-500/20 text-emerald-300' : 'bg-slate-800/80 text-slate-300'
                      }`}
                    >
                      <Icon className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-slate-100 truncate">{item.label}</div>
                      <div className="text-xs text-slate-400 truncate">{item.hint}</div>
                    </div>
                  </div>
                  {active && <CornerDownLeft className="w-3.5 h-3.5 text-emerald-400 shrink-0" />}
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
