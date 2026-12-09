import { useState } from 'react';
import { RefreshCw, Stethoscope } from 'lucide-react';
import type { ConfigFieldUiMeta, ModuleRuntimeStatus, PowerModuleManifest } from '@powerstation/shared';
import { apiRequest } from '../lib/api';
import { ConfirmDialog } from './ConfirmDialog';
import { ConnectivityDiagBar, type DiagnosticResult } from './ConnectivityDiagBar';
import { Switch } from './ui/Controls';
import { useToast } from './ui/Toast';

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

const MODULE_ZH_TITLE: Record<string, string> = {
  'channel-dingtalk': '钉钉交互通道',
  'model-openai-api': 'OpenAI 原厂 API',
  'model-gemini-api': 'Gemini 原厂 API',
  'model-codex-cli': 'OpenAI Codex CLI（Pro 订阅池）',
  'model-gemini-cli': 'Gemini / Antigravity CLI（Pro 订阅池）',
  'model-ollama': 'Ollama 本地离线模型（L0）',
  'tools-core': '核心工具集（文件与受控 Shell）',
  'tools-worktree': 'Git Worktree 隔离工具',
  'tools-playwright': 'Playwright Teambition 扩展（可选）',
  'tools-mcp-host': 'MCP 扩展宿主',
  'tools-macos': 'macOS 原生辅助工具',
  'source-webhook-generic': '通用 Webhook 事件源',
  'source-github': 'GitHub Webhook 事件源',
  'source-teambition': 'Teambition 事件源',
};

const CORE_MODULES = new Set(['channel-dingtalk', 'tools-core']);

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
    style: 'bg-slate-800/80 text-slate-300 border-slate-700',
    dot: 'bg-slate-500',
  },
};

const RELOAD_LABEL: Record<string, string> = {
  hot_swap: '热生效',
  module_restart: '单模块热重启',
  process_restart: '需重启进程',
};

export function ModuleToggleCard({ mod, onChanged }: ModuleToggleCardProps) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [diag, setDiag] = useState<DiagnosticResult | null>(null);
  const [confirmDisableOpen, setConfirmDisableOpen] = useState(false);

  const enabled = mod.status?.enabled ?? true;
  const health = mod.status?.health ?? 'DISABLED';
  const healthMeta = HEALTH_LABEL[health] ?? HEALTH_LABEL.DISABLED!;
  const displayTitle = MODULE_ZH_TITLE[mod.manifest.id] ?? mod.sectionTitle;

  const executeToggle = async (nextEnabled: boolean) => {
    setBusy(true);
    try {
      await apiRequest(`/modules/${encodeURIComponent(mod.manifest.id)}/toggle`, {
        method: 'POST',
        body: { enabled: nextEnabled },
      });
      toast.success(nextEnabled ? `已启用「${displayTitle}」` : `已停用「${displayTitle}」`);
      onChanged();
    } catch (err) {
      toast.error(
        `切换模块「${displayTitle}」失败`,
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setBusy(false);
    }
  };

  const handleToggleRequest = (nextEnabled: boolean) => {
    if (!nextEnabled && CORE_MODULES.has(mod.manifest.id)) {
      setConfirmDisableOpen(true);
      return;
    }
    void executeToggle(nextEnabled);
  };

  const handleReload = async () => {
    setBusy(true);
    try {
      await apiRequest(`/modules/${encodeURIComponent(mod.manifest.id)}/reload`, {
        method: 'POST',
      });
      toast.success(`「${displayTitle}」已完成平滑热重载`);
      onChanged();
    } catch (err) {
      toast.error(
        `热重载「${displayTitle}」失败`,
        err instanceof Error ? err.message : String(err),
      );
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
      if (res.data.ok) {
        toast.success(`「${displayTitle}」连通性诊断通过`);
      } else {
        toast.warning(`「${displayTitle}」诊断发现异常`, '请展开卡片内明细排查。');
      }
    } catch (err) {
      toast.error(
        `诊断「${displayTitle}」失败`,
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="surface-card surface-card-hover rounded-2xl p-4 flex flex-col justify-between gap-3.5">
      <div className="space-y-2.5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1.5">
            <div className="text-sm font-semibold text-white leading-snug" title={displayTitle}>
              {displayTitle}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[10px] whitespace-nowrap ${healthMeta.style}`}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${healthMeta.dot}`} />
                {healthMeta.text}
              </span>
              <span className="px-1.5 py-0.5 rounded bg-slate-900/90 border border-slate-800 text-[10px] text-slate-300 whitespace-nowrap">
                {RELOAD_LABEL[mod.manifest.reloadMode] ?? mod.manifest.reloadMode}
              </span>
            </div>
          </div>

          <Switch
            checked={enabled}
            disabled={busy}
            label={enabled ? `停用 ${displayTitle}` : `启用 ${displayTitle}`}
            onChange={handleToggleRequest}
          />
        </div>

        <div className="text-[11px] font-mono text-slate-400 truncate">
          {mod.manifest.id} · v{mod.manifest.version}
        </div>

        {mod.status?.summary && (
          <div className="text-xs text-slate-400 line-clamp-2 leading-relaxed" title={mod.status.summary}>
            {mod.status.summary}
          </div>
        )}
      </div>

      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="button"
            disabled={busy || !enabled}
            onClick={() => void handleReload()}
            className="px-2.5 py-1.5 rounded-lg bg-slate-800/90 hover:bg-slate-700/90 disabled:opacity-40 text-xs text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} />
            平滑热重载
          </button>
          {mod.hasDiagnostic && (
            <button
              type="button"
              disabled={busy || !enabled}
              onClick={() => void handleDiagnose()}
              className="px-2.5 py-1.5 rounded-lg bg-sky-500/12 hover:bg-sky-500/20 border border-sky-500/25 disabled:opacity-40 text-xs text-sky-300 inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
            >
              <Stethoscope className="w-3.5 h-3.5" />
              一键诊断
            </button>
          )}
        </div>

        <ConnectivityDiagBar result={diag} />
      </div>

      <ConfirmDialog
        open={confirmDisableOpen}
        title={`确认停用核心模块「${displayTitle}」？`}
        description="停用核心模块将立即影响消息通道或基础工具调用，确认要将其停用吗？"
        confirmLabel="确认停用"
        danger
        busy={busy}
        onConfirm={() => {
          setConfirmDisableOpen(false);
          void executeToggle(false);
        }}
        onCancel={() => setConfirmDisableOpen(false)}
      />
    </div>
  );
}
