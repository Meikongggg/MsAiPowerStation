import { useCallback, useEffect, useState } from 'react';
import { History, RotateCcw, X } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { ConfirmDialog } from './ConfirmDialog';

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

export function ConfigGitHistoryModal({
  domain,
  open,
  onClose,
  onRolledBack,
}: ConfigGitHistoryModalProps) {
  const [history, setHistory] = useState<CommitEntry[]>([]);
  const [selectedSha, setSelectedSha] = useState<string | null>(null);
  const [diffText, setDiffText] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [pendingRollbackSha, setPendingRollbackSha] = useState<string | null>(null);

  const loadHistory = useCallback(async (diffSha?: string) => {
    const qs = diffSha ? `?diff=${encodeURIComponent(diffSha)}` : '';
    const res = await apiRequest<{ history: CommitEntry[]; diff?: string }>(
      `/config/${encodeURIComponent(domain)}/history${qs}`,
    );
    setHistory(res.data.history);
    if (res.data.diff !== undefined) setDiffText(res.data.diff);
  }, [domain]);

  useEffect(() => {
    if (open) {
      void loadHistory();
    }
  }, [open, loadHistory]);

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
      onRolledBack();
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in">
      <div className="surface-card rounded-2xl w-full max-w-4xl max-h-[80vh] flex flex-col overflow-hidden shadow-2xl">
        <div className="px-4 py-3 border-b border-slate-800/80 flex items-center justify-between bg-slate-900/50">
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <History className="w-4 h-4 text-emerald-400" />
            配置历史快照与一键回滚 · <span className="font-mono text-emerald-300">{domain}</span>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-white transition-colors">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 flex-1 overflow-hidden">
          <div className="border-r border-slate-800/80 overflow-y-auto divide-y divide-slate-800/60">
            {history.map((c) => (
              <div
                key={c.sha}
                onClick={() => handleSelect(c.sha)}
                className={`p-3 cursor-pointer text-xs space-y-1 transition-colors ${
                  selectedSha === c.sha ? 'bg-slate-800/80' : 'hover:bg-slate-800/40'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="font-mono text-emerald-400">{c.shortSha}</span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={(e) => {
                      e.stopPropagation();
                      setPendingRollbackSha(c.sha);
                    }}
                    className="px-2 py-0.5 rounded-md bg-amber-800/80 hover:bg-amber-700 text-amber-100 flex items-center gap-1 transition-colors"
                  >
                    <RotateCcw className="w-3 h-3" />
                    回滚
                  </button>
                </div>
                <div className="text-slate-200 line-clamp-2">{c.message}</div>
                <div className="text-[10px] text-slate-500">{c.timestampIso}</div>
              </div>
            ))}
          </div>

          <div className="md:col-span-2 p-3 overflow-auto bg-slate-950/90 font-mono text-xs text-slate-200 whitespace-pre">
            {diffText || '点击左侧任意快照记录查看差异对比'}
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={pendingRollbackSha !== null}
        title="确认回滚配置快照"
        description={`确认将 ${domain} 回滚至快照 ${pendingRollbackSha?.slice(0, 7) ?? ''} 并立即热生效？`}
        confirmLabel="确认回滚"
        danger
        onConfirm={() => void executeRollback()}
        onCancel={() => setPendingRollbackSha(null)}
      />
    </div>
  );
}
