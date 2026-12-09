import type { ReactNode } from 'react';

export interface SegmentedTabOption<T extends string> {
  id: T;
  label: string;
  badge?: string | number;
  icon?: ReactNode;
}

export interface SegmentedTabsProps<T extends string> {
  options: Array<SegmentedTabOption<T>>;
  value: T;
  onChange: (next: T) => void;
  size?: 'sm' | 'md';
  className?: string;
}

/**
 * 统一玻璃态分段切换控件（用于全站配置域、看板时间范围、抽屉标签与排障子页签）
 */
export function SegmentedTabs<T extends string>({
  options,
  value,
  onChange,
  size = 'md',
  className = '',
}: SegmentedTabsProps<T>) {
  const pad = size === 'sm' ? 'px-2.5 py-1 text-xs' : 'px-3 py-1.5 text-xs';
  return (
    <div
      role="tablist"
      className={`inline-flex flex-wrap items-center gap-1 rounded-xl border border-slate-800/90 bg-slate-950/85 p-1 ${className}`}
    >
      {options.map((opt) => {
        const active = opt.id === value;
        return (
          <button
            key={opt.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(opt.id)}
            className={`${pad} rounded-lg font-medium whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 transition-all ${
              active
                ? 'bg-emerald-500/20 text-emerald-200 border border-emerald-500/35 shadow-sm'
                : 'text-slate-400 border border-transparent hover:text-slate-100 hover:bg-slate-800/50'
            }`}
          >
            {opt.icon}
            <span>{opt.label}</span>
            {opt.badge !== undefined && (
              <span
                className={`font-mono text-[10px] tabular-nums px-1.5 py-0.2 rounded-full ${
                  active ? 'bg-emerald-500/25 text-emerald-200' : 'bg-slate-800/90 text-slate-400'
                }`}
              >
                {opt.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label?: string;
  id?: string;
}

/**
 * 统一胶囊拨动开关（用于模块治理卡片与 SchemaForm toggle 字段）
 */
export function Switch({ checked, onChange, disabled = false, label, id }: SwitchProps) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      title={label}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
        checked ? 'bg-emerald-500' : 'bg-slate-700'
      }`}
    >
      <span
        className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
          checked ? 'translate-x-4.5' : 'translate-x-1'
        }`}
      />
    </button>
  );
}
