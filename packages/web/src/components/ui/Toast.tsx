import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';

export type ToastKind = 'success' | 'error' | 'warning' | 'info';

export interface ToastItem {
  id: string;
  kind: ToastKind;
  title: string;
  detail?: string;
}

interface ToastContextValue {
  push: (toast: Omit<ToastItem, 'id'>) => void;
  success: (title: string, detail?: string) => void;
  error: (title: string, detail?: string) => void;
  warning: (title: string, detail?: string) => void;
  info: (title: string, detail?: string) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

const KIND_STYLES: Record<ToastKind, { border: string; icon: typeof Info; iconCls: string }> = {
  success: {
    border: 'border-emerald-500/40 bg-[#0b1614]/95',
    icon: CheckCircle2,
    iconCls: 'text-emerald-400',
  },
  error: {
    border: 'border-red-500/45 bg-[#190c10]/95',
    icon: XCircle,
    iconCls: 'text-red-400',
  },
  warning: {
    border: 'border-amber-500/45 bg-[#18130a]/95',
    icon: AlertTriangle,
    iconCls: 'text-amber-400',
  },
  info: {
    border: 'border-sky-500/40 bg-[#0b131d]/95',
    icon: Info,
    iconCls: 'text-sky-400',
  },
};

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);

  const dismiss = useCallback((id: string) => {
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const push = useCallback(
    (toast: Omit<ToastItem, 'id'>) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setItems((prev) => [...prev.slice(-3), { ...toast, id }]);
      const durationMs = toast.kind === 'error' ? 6000 : 3500;
      window.setTimeout(() => {
        setItems((prev) => prev.filter((item) => item.id !== id));
      }, durationMs);
    },
    [],
  );

  const value: ToastContextValue = {
    push,
    success: (title, detail) => push({ kind: 'success', title, ...(detail ? { detail } : {}) }),
    error: (title, detail) => push({ kind: 'error', title, ...(detail ? { detail } : {}) }),
    warning: (title, detail) => push({ kind: 'warning', title, ...(detail ? { detail } : {}) }),
    info: (title, detail) => push({ kind: 'info', title, ...(detail ? { detail } : {}) }),
  };

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div
        aria-live="polite"
        aria-atomic="false"
        className="fixed bottom-5 right-5 z-[60] flex flex-col gap-2 w-full max-w-sm pointer-events-none px-4 sm:px-0"
      >
        {items.map((item) => {
          const meta = KIND_STYLES[item.kind];
          const Icon = meta.icon;
          return (
            <div
              key={item.id}
              role={item.kind === 'error' ? 'alert' : 'status'}
              className={`pointer-events-auto rounded-xl border px-3.5 py-2.5 shadow-2xl backdrop-blur-md flex items-start gap-2.5 animate-fade-in ${meta.border}`}
            >
              <Icon className={`w-4 h-4 shrink-0 mt-0.5 ${meta.iconCls}`} />
              <div className="min-w-0 flex-1 text-xs">
                <div className="font-medium text-slate-100">{item.title}</div>
                {item.detail && (
                  <div className="text-slate-300 mt-0.5 break-words leading-relaxed">{item.detail}</div>
                )}
              </div>
              <button
                type="button"
                aria-label="关闭通知"
                onClick={() => dismiss(item.id)}
                className="text-slate-400 hover:text-slate-100 p-0.5 rounded transition-colors shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useToast must be used within ToastProvider');
  }
  return ctx;
}
