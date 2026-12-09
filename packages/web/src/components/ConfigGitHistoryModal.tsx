import { useCallback, useEffect, useId, useState } from 'react';
import { History, RotateCcw, X } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { ConfirmDialog } from './ConfirmDialog';
import { useToast } from './ui/Toast';

interface CommitEntry {
  sha: string;
  shortSha: string;
  message: string;
  timestampIso: string;
}

export interface ConfigGitHistoryModalProps {
  domain: string;
  open: boolean;
  onClose: () => void;
  onRolledBack: () => void;
}

function renderHighlightedDiff(diffText: string) {
  const lines = diffText.split('\n');
  return (
    <div className="font-mono text-xs leading-5">
      {lines.map((line, idx) => {
        let cls = 'text-slate-300';
        if (line.startsWith('+++') || line.startsWith('---')) {
          cls = 'text-slate-400 font-semibold';
        } else if (line.startsWith('@@')) {
          cls = 'text-sky-300 bg-sky-950/40';
        } else if (line.startsWith('+')) {
          cls = 'text-emerald-300 bg-emerald-950/35';
        } else if (line.startsWith('-')) {
          cls = 'text-red-300 bg-red-950/35';
        }
        return (
          <div key={idx} className={`flex px-2 ${cls}`}>
            <span className="w-8 shrink-0 select-none text-right pr-2.5 text-slate-500 tabular-nums">
              {idx + 1}
            </span>
            <span className="whitespace-pre">{line || ' '}</span>
          </div>
        );
      })}
    </div>
  );
}

export function ConfigGitHistoryModal({
  domain,
  open,
  onClose,
  onRolledBack,
}: ConfigGitHistoryModalProps) {
  const toast = useToast();
  const titleId = useId();
  const [history, setHistory] = useState<CommitEntry[]>([]);
  const [selectedSha, setSelectedSha] = useState<string | null>(null);
  const [diffText, setDiffText] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingRollbackSha, setPendingRollbackSha] = useState<string | null>(null);

  const loadHistory = useCallback(
    async (diffSha?: string) => {
      setLoading(true);
      setError(null);
      try {
        const qs = diffSha ? `?diff=${encodeURIComponent(diffSha)}` : '';
        const res = await apiRequest<{ history: CommitEntry[]; diff?: string }>(
          `/config/${encodeURIComponent(domain)}/history${qs}`,
        );
        setHistory(res.data.history);
        if (res.data.diff !== undefined) setDiffText(res.data.diff);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [domain],
  );

  useEffect(() => {
    if (open) {
      setSelectedSha(null);
      setDiffText('');
      void loadHistory();
    }
  }, [open, loadHistory]);

  useEffect(() => {
    if (!open || pendingRollbackSha !== null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, busy, pendingRollbackSha, onClose]);

  if (!open) return null;

  const handleSelect = (sha: string) => {
    setSelectedSha(sha);
    void loadHistory(sha);
  };

  const executeRollback = async () => {
    if (!pendingRollbackSha) return;
    const sha = pendingRollbackSha;
    setPendingRollbackSha(null);
    setBusy(true);
    try {
      await apiRequest(`/config/${encodeURIComponent(domain)}/rollback`, {
        method: 'POST',
        body: { commitSha: sha },
      });
      toast.success(`已将 ${domain} 回滚至快照 ${sha.slice(0, 7)}`);
      onRolledBack();
      onClose();
    } catch (err) {
      toast.error('回滚配置失败', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="surface-card rounded-2xl w-full max-w-4xl max-h-[82vh] flex flex-col overflow-hidden shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-slate-800/80 flex items-center justify-between bg-slate-900/50">
          <div id={titleId} className="flex items-center gap-2 text-sm font-semibold text-white">
            <History className="w-4 h-4 text-emerald-400" />
            配置历史快照与一键回滚 · <span className="font-mono text-emerald-300">{domain}</span>
          </div>
          <button
            type="button"
            aria-label="关闭历史快照弹窗"
            onClick={onClose}
            className="text-slate-400 hover:text-white p-1 rounded transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {error && (
          <div className="px-4 py-2 bg-red-950/60 border-b border-red-800/60 text-xs text-red-200">
            加载历史失败：{error}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-3 flex-1 overflow-hidden">
          <div className="border-r border-slate-800/80 overflow-y-auto divide-y divide-slate-800/60">
            {history.length === 0 && !loading ? (
              <div className="p-6 text-center text-xs text-slate-400">暂无配置快照记录</div>
            ) : (
              history.map((c) => {
                const selected = selectedSha === c.sha;
                return (
                  <div
                    key={c.sha}
                    className={`p-3 text-xs space-y-1.5 transition-colors ${
                      selected ? 'bg-emerald-500/10 border-l-2 border-l-emerald-400' : 'hover:bg-slate-800/40'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => handleSelect(c.sha)}
                        className="font-mono text-emerald-400 hover:text-emerald-300 text-left"
                      >
                        {c.shortSha}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setPendingRollbackSha(c.sha)}
                        className="px-2 py-0.5 rounded-md bg-amber-800/80 hover:bg-amber-700 disabled:opacity-50 text-amber-100 inline-flex items-center gap-1 whitespace-nowrap transition-colors"
                      >
                        <RotateCcw className="w-3 h-3" />
                        回滚
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleSelect(c.sha)}
                      className="w-full text-left space-y-1"
                    >
                      <div className="text-slate-200 line-clamp-2">{c.message}</div>
                      <div className="text-[11px] font-mono text-slate-400 tabular-nums">
                        {c.timestampIso}
                      </div>
                    </button>
                  </div>
                );
              })
            )}
          </div>

          <div className="md:col-span-2 py-2 overflow-auto bg-slate-950/90">
            {loading && !diffText ? (
              <div className="p-4 text-xs text-slate-400">正在加载差异对比...</div>
            ) : diffText ? (
              renderHighlightedDiff(diffText)
            ) : (
              <div className="p-4 text-xs text-slate-400">点击左侧任意快照记录查看差异对比</div>
            )}
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={pendingRollbackSha !== null}
        title="确认回滚配置快照"
        description={`确认将 ${domain} 回滚至快照 ${pendingRollbackSha?.slice(0, 7) ?? ''} 并立即热生效？`}
        confirmLabel="确认回滚"
        danger
        busy={busy}
        onConfirm={() => void executeRollback()}
        onCancel={() => setPendingRollbackSha(null)}
      />
    </div>
  );
}
