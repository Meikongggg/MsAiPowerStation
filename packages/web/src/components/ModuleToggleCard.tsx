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

export function ModuleToggleCard({ mod, onChanged }: ModuleToggleCardProps) {
  const [busy, setBusy] = useState(false);
  const [diag, setDiag] = useState<DiagnosticResult | null>(null);
  const enabled = mod.status?.enabled ?? true;
  const health = mod.status?.health ?? 'DISABLED';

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
    <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="text-sm font-semibold text-white flex items-center gap-2">
            <span>{mod.sectionTitle}</span>
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] font-mono ${
                health === 'HEALTHY'
                  ? 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                  : health === 'DEGRADED'
                    ? 'bg-amber-950 text-amber-300 border border-amber-800'
                    : 'bg-slate-800 text-slate-400'
              }`}
            >
              {health}
            </span>
          </div>
          <div className="text-xs font-mono text-slate-400 mt-0.5">
            {mod.manifest.id} · v{mod.manifest.version} · {mod.manifest.reloadMode}
          </div>
          {mod.status?.summary && (
            <div className="text-xs text-slate-400 mt-1">{mod.status.summary}</div>
          )}
        </div>

        <label className="inline-flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer">
          <input
            type="checkbox"
            checked={enabled}
            disabled={busy}
            onChange={() => void handleToggle()}
            className="h-4 w-4 accent-emerald-500"
          />
          {enabled ? '已启用' : '已停用'}
        </label>
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={busy || !enabled}
          onClick={() => void handleReload()}
          className="px-2.5 py-1 rounded-md bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-xs text-slate-200 flex items-center gap-1"
        >
          <RefreshCw className="w-3 h-3" />
          平滑热重载
        </button>
        {mod.hasDiagnostic && (
          <button
            type="button"
            disabled={busy || !enabled}
            onClick={() => void handleDiagnose()}
            className="px-2.5 py-1 rounded-md bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-xs text-sky-300 flex items-center gap-1"
          >
            <Stethoscope className="w-3 h-3" />
            一键诊断
          </button>
        )}
      </div>

      <ConnectivityDiagBar result={diag} />
    </div>
  );
}
