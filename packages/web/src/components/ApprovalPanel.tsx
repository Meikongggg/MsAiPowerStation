import { useEffect, useState } from 'react';
import { ArrowUpRight, CheckCircle2, Clock, Edit3, ShieldAlert, XCircle } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { useToast } from './ui/Toast';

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
  onSelectSession?: (sessionId: string) => void;
}

const RISK_LEVEL_LABEL: Record<ApprovalItem['risk_level'], string> = {
  MEDIUM: '中风险',
  HIGH: '高风险',
  CRITICAL: '极高风险',
};

export function ApprovalPanel({ approvals, onDecided, onSelectSession }: ApprovalPanelProps) {
  const toast = useToast();
  const [instructions, setInstructions] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const pending = approvals.filter((a) => a.status === 'PENDING');

  useEffect(() => {
    if (pending.length === 0) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [pending.length]);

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
      toast.success(
        decision === 'approve'
          ? '已批准执行并同步锁定各渠道卡片'
          : decision === 'revise'
            ? '已发送补充指令重做'
            : '已拒绝该高危操作',
      );
      onDecided();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      toast.error('审批提交失败', message);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section
      aria-label="待审批高危操作队列"
      className="rounded-2xl border border-red-500/35 bg-red-950/25 backdrop-blur-md p-4 space-y-3 shadow-lg shadow-red-950/20"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-red-200 font-semibold text-sm">
          <ShieldAlert className="w-4 h-4 text-red-400 shrink-0" />
          待审批高危操作（{pending.length}）· 与钉钉双向实时同步
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="text-xs text-red-200 bg-red-900/50 border border-red-700 rounded-lg px-3 py-1.5"
        >
          {error}
        </div>
      )}

      <div className="space-y-3">
        {pending.map((item) => {
          const remainingMs = item.expires_at_ms - nowMs;
          const remainingMin = Math.max(0, Math.ceil(remainingMs / 60_000));
          const expired = remainingMs <= 0;
          const urgent = !expired && remainingMin <= 5;
          const isBusy = busyId === item.approval_id;
          return (
            <div
              key={item.approval_id}
              className="rounded-xl border border-red-900/80 bg-slate-950/85 p-3.5 space-y-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="px-2 py-0.5 rounded-md bg-red-900/70 border border-red-500/30 text-red-200 text-[11px] font-medium whitespace-nowrap">
                    一级审批 · {RISK_LEVEL_LABEL[item.risk_level]}
                  </span>
                  <span className="font-mono text-slate-200">{item.tool_name}</span>
                  {onSelectSession ? (
                    <button
                      type="button"
                      onClick={() => onSelectSession(item.session_id)}
                      className="inline-flex items-center gap-0.5 font-mono text-sky-300 hover:text-sky-200 underline-offset-2 hover:underline"
                    >
                      {item.session_id}
                      <ArrowUpRight className="w-3 h-3" />
                    </button>
                  ) : (
                    <span className="text-slate-400 font-mono">({item.session_id})</span>
                  )}
                </div>
                <span
                  className={`inline-flex items-center gap-1 font-mono tabular-nums ${
                    expired || urgent ? 'text-red-300 font-semibold' : 'text-amber-300'
                  }`}
                >
                  <Clock className="w-3.5 h-3.5" />
                  {expired ? '已超时，等待系统自动拒绝' : `剩余约 ${remainingMin} 分钟超时自动拒绝`}
                </span>
              </div>

              <pre className="text-xs font-mono text-slate-200 bg-slate-900 rounded-lg p-2.5 overflow-x-auto whitespace-pre-wrap max-h-48 overflow-y-auto">
                {item.summary_markdown}
              </pre>

              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  aria-label="补充约束或拒绝原因"
                  value={instructions[item.approval_id] ?? ''}
                  onChange={(e) =>
                    setInstructions((prev) => ({ ...prev, [item.approval_id]: e.target.value }))
                  }
                  placeholder="选填：输入补充约束、修改指令或拒绝原因（点重做时必填）"
                  className="flex-1 rounded-lg bg-slate-900 border border-slate-700 px-3 py-1.5 text-xs text-slate-100"
                />
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={isBusy || expired}
                    onClick={() => void submitDecision(item.approval_id, 'approve')}
                    className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white inline-flex items-center gap-1 whitespace-nowrap transition-colors"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    批准执行
                  </button>
                  <button
                    type="button"
                    disabled={isBusy || expired}
                    onClick={() => void submitDecision(item.approval_id, 'revise')}
                    className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-xs font-medium text-white inline-flex items-center gap-1 whitespace-nowrap transition-colors"
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                    补充指令重做
                  </button>
                  <button
                    type="button"
                    disabled={isBusy || expired}
                    onClick={() => void submitDecision(item.approval_id, 'reject')}
                    className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-red-900 disabled:opacity-50 text-xs font-medium text-red-200 inline-flex items-center gap-1 whitespace-nowrap transition-colors"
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
