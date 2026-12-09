import { useState } from 'react';
import { CheckCircle2, Edit3, ShieldAlert, XCircle } from 'lucide-react';
import { apiRequest } from '../lib/api';

export interface ApprovalItem {
  approval_id: string;
  run_id: string;
  session_id: string;
  tool_name: string;
  risk_level: 'MEDIUM' | 'HIGH' | 'CRITICAL';
  summary_markdown: string;
  status: string;
  expires_at_ms: number;
}

export interface ApprovalPanelProps {
  approvals: ApprovalItem[];
  onDecided: () => void;
}

const RISK_LEVEL_LABEL: Record<ApprovalItem['risk_level'], string> = {
  MEDIUM: '中风险',
  HIGH: '高风险',
  CRITICAL: '极高风险',
};

export function ApprovalPanel({ approvals, onDecided }: ApprovalPanelProps) {
  const [instructions, setInstructions] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pending = approvals.filter((a) => a.status === 'PENDING');
  if (pending.length === 0) return null;

  const submitDecision = async (
    approvalId: string,
    decision: 'approve' | 'revise' | 'reject',
  ) => {
    const instruction = instructions[approvalId]?.trim();
    if (decision === 'revise' && !instruction) {
      setError('选择“补充指令重做”时请先填写补充说明。');
      return;
    }
    setError(null);
    setBusyId(approvalId);
    try {
      await apiRequest(`/approvals/${encodeURIComponent(approvalId)}/decide`, {
        method: 'POST',
        body: {
          decision,
          ...(instruction ? { operatorInstruction: instruction } : {}),
        },
      });
      onDecided();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="rounded-2xl border border-red-500/35 bg-red-950/25 backdrop-blur-md p-4 space-y-3 shadow-lg shadow-red-950/20">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 text-red-200 font-semibold text-sm">
          <ShieldAlert className="w-4 h-4 text-red-400" />
          待审批高危操作（{pending.length}）· 与钉钉双向实时同步
        </div>
      </div>

      {error && (
        <div className="text-xs text-red-200 bg-red-900/50 border border-red-700 rounded-md px-3 py-1.5">
          {error}
        </div>
      )}

      <div className="space-y-3">
        {pending.map((item) => {
          const remainingMin = Math.max(0, Math.ceil((item.expires_at_ms - Date.now()) / 60_000));
          const isBusy = busyId === item.approval_id;
          return (
            <div
              key={item.approval_id}
              className="rounded-lg border border-red-900/80 bg-slate-950/80 p-3 space-y-2"
            >
              <div className="flex items-center justify-between text-xs">
                <div className="flex items-center gap-2">
                  <span className="px-2 py-0.5 rounded-md bg-red-900/70 border border-red-500/30 text-red-200 text-[11px] font-medium">
                    一级审批 · {RISK_LEVEL_LABEL[item.risk_level]}
                  </span>
                  <span className="font-mono text-slate-300">{item.tool_name}</span>
                  <span className="text-slate-500">({item.session_id})</span>
                </div>
                <span className="text-amber-300">剩余约 {remainingMin} 分钟超时自动拒绝</span>
              </div>

              <pre className="text-xs font-mono text-slate-200 bg-slate-900 rounded p-2 overflow-x-auto whitespace-pre-wrap">
                {item.summary_markdown}
              </pre>

              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  value={instructions[item.approval_id] ?? ''}
                  onChange={(e) =>
                    setInstructions((prev) => ({ ...prev, [item.approval_id]: e.target.value }))
                  }
                  placeholder="选填：输入补充约束、修改指令或拒绝原因（点重做时必填）"
                  className="flex-1 rounded-md bg-slate-900 border border-slate-700 px-3 py-1.5 text-xs text-slate-100"
                />
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void submitDecision(item.approval_id, 'approve')}
                    className="px-3 py-1.5 rounded-md bg-emerald-700 hover:bg-emerald-600 disabled:opacity-50 text-xs font-medium text-white flex items-center gap-1"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    批准执行
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void submitDecision(item.approval_id, 'revise')}
                    className="px-3 py-1.5 rounded-md bg-amber-700 hover:bg-amber-600 disabled:opacity-50 text-xs font-medium text-white flex items-center gap-1"
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                    补充指令重做
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void submitDecision(item.approval_id, 'reject')}
                    className="px-3 py-1.5 rounded-md bg-slate-800 hover:bg-red-900 disabled:opacity-50 text-xs font-medium text-red-200 flex items-center gap-1"
                  >
                    <XCircle className="w-3.5 h-3.5" />
                    拒绝
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
