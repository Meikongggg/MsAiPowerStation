import { useState } from 'react';
import { RefreshCw, Stethoscope } from 'lucide-react';
import type { ConfigFieldUiMeta, ModuleRuntimeStatus, PowerModuleManifest } from '@powerstation/shared';
import { apiRequest } from '../lib/api';
import { ConnectivityDiagBar, type DiagnosticResult } from './ConnectivityDiagBar';

export interface DiscoveredModule {
  manifest: PowerModuleManifest;
  status?: ModuleRuntimeStatus;
  hasDiagnostic: boolean;
  sectionTitle: string;
  uiMeta: ConfigFieldUiMeta[];
}

export interface ModuleToggleCardProps {
  mod: DiscoveredModule;
  onChanged: () => void;
}

const HEALTH_LABEL: Record<string, { text: string; style: string; dot: string }> = {
  HEALTHY: {
    text: '运行正常',
    style: 'bg-emerald-500/12 text-emerald-300 border-emerald-500/30',
    dot: 'bg-emerald-400',
  },
  DEGRADED: {
    text: '已降级',
    style: 'bg-amber-500/12 text-amber-300 border-amber-500/30',
    dot: 'bg-amber-400',
  },
  DISABLED: {
    text: '已停用',
    style: 'bg-slate-800/80 text-slate-400 border-slate-700',
    dot: 'bg-slate-500',
  },
};

const RELOAD_LABEL: Record<string, string> = {
  hot_swap: '热生效',
  module_restart: '单模块热重启',
  process_restart: '需重启进程',
};

export function ModuleToggleCard({ mod, onChanged }: ModuleToggleCardProps) {
  const [busy, setBusy] = useState(false);
  const [diag, setDiag] = useState<DiagnosticResult | null>(null);
  const enabled = mod.status?.enabled ?? true;
  const health = mod.status?.health ?? 'DISABLED';
  const healthMeta = HEALTH_LABEL[health] ?? HEALTH_LABEL.DISABLED!;

  const handleToggle = async () => {
    setBusy(true);
    try {
      await apiRequest(`/modules/${encodeURIComponent(mod.manifest.id)}/toggle`, {
        method: 'POST',
        body: { enabled: !enabled },
      });
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  const handleReload = async () => {
    setBusy(true);
    try {
      await apiRequest(`/modules/${encodeURIComponent(mod.manifest.id)}/reload`, {
        method: 'POST',
      });
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  const handleDiagnose = async () => {
    setBusy(true);
    try {
      const res = await apiRequest<DiagnosticResult>(
        `/modules/${encodeURIComponent(mod.manifest.id)}/diagnose`,
        { method: 'POST' },
      );
      setDiag(res.data);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="surface-card surface-card-hover rounded-2xl p-4 space-y-3.5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-sm font-semibold text-white flex flex-wrap items-center gap-2">
            <span className="truncate">{mod.sectionTitle}</span>
            <span
              className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[10px] ${healthMeta.style}`}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${healthMeta.dot}`} />
              {healthMeta.text}
            </span>
          </div>
          <div className="text-[11px] font-mono text-slate-500 mt-1">
            {mod.manifest.id} · v{mod.manifest.version} · {RELOAD_LABEL[mod.manifest.reloadMode] ?? mod.manifest.reloadMode}
          </div>
          {mod.status?.summary && (
            <div className="text-xs text-slate-400 mt-1.5 line-clamp-2">{mod.status.summary}</div>
          )}
        </div>

        {/* Sleek Pill Switch */}
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          disabled={busy}
          onClick={() => void handleToggle()}
          title={enabled ? '点击停用模块' : '点击启用模块'}
          className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
            enabled ? 'bg-emerald-500' : 'bg-slate-700'
          }`}
        >
          <span
            className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
              enabled ? 'translate-x-4.5' : 'translate-x-1'
            }`}
          />
        </button>
      </div>

      <div className="flex items-center gap-2 pt-1">
        <button
          type="button"
          disabled={busy || !enabled}
          onClick={() => void handleReload()}
          className="px-2.5 py-1.5 rounded-lg bg-slate-800/90 hover:bg-slate-700/90 disabled:opacity-40 text-xs text-slate-200 flex items-center gap-1.5 transition-colors"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} />
          平滑热重载
        </button>
        {mod.hasDiagnostic && (
          <button
            type="button"
            disabled={busy || !enabled}
            onClick={() => void handleDiagnose()}
            className="px-2.5 py-1.5 rounded-lg bg-sky-500/12 hover:bg-sky-500/20 border border-sky-500/25 disabled:opacity-40 text-xs text-sky-300 flex items-center gap-1.5 transition-colors"
          >
            <Stethoscope className="w-3.5 h-3.5" />
            一键诊断
          </button>
        )}
      </div>

      <ConnectivityDiagBar result={diag} />
    </div>
  );
}
