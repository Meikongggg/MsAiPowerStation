import { useCallback, useEffect, useState } from 'react';
import { History, RotateCcw, X } from 'lucide-react';
import { apiRequest } from '../lib/api';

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

  const handleRollback = async (sha: string) => {
    if (!window.confirm(`确认将 ${domain} 回滚至快照 ${sha.slice(0, 7)} 并立即热生效？`)) return;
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
    <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
      <div className="bg-slate-900 border border-slate-700 rounded-xl w-full max-w-4xl max-h-[80vh] flex flex-col overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <History className="w-4 h-4 text-emerald-400" />
            配置 Git 快照历史与一键回滚 · <span className="font-mono">{domain}</span>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-white">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 flex-1 overflow-hidden">
          <div className="border-r border-slate-800 overflow-y-auto divide-y divide-slate-800/70">
            {history.map((c) => (
              <div
                key={c.sha}
                onClick={() => handleSelect(c.sha)}
                className={`p-3 cursor-pointer text-xs space-y-1 ${
                  selectedSha === c.sha ? 'bg-slate-800' : 'hover:bg-slate-800/40'
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="font-mono text-emerald-400">{c.shortSha}</span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleRollback(c.sha);
                    }}
                    className="px-2 py-0.5 rounded bg-amber-800/80 hover:bg-amber-700 text-amber-100 flex items-center gap-1"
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

          <div className="md:col-span-2 p-3 overflow-auto bg-slate-950 font-mono text-xs text-slate-200 whitespace-pre">
            {diffText || '点击左侧任意 Commit 查看 Unified Diff'}
          </div>
        </div>
      </div>
    </div>
  );
}
