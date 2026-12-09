import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  FolderGit2,
  Play,
  RefreshCw,
  ShieldCheck,
  ShieldQuestion,
  Trash2,
  Webhook,
  XCircle,
} from 'lucide-react';
import { apiRequest } from '../lib/api';
import { ConfirmDialog } from './ConfirmDialog';
import { SegmentedTabs } from './ui/Controls';
import { useToast } from './ui/Toast';

type ToolTab = 'seatbelt' | 'policy' | 'webhook' | 'worktrees';

interface SeatbeltCheckItem {
  id: string;
  name: string;
  ok: boolean;
  detail: string;
}

interface SeatbeltReport {
  ok: boolean;
  nestedSandboxDetected: boolean;
  checks: SeatbeltCheckItem[];
}

interface PolicyEvalResult {
  tier: 'TIER_0_ALLOW' | 'TIER_1_APPROVAL' | 'TIER_2_DENY';
  riskLevel: string;
  ruleId: string;
  reason: string;
}

interface WebhookDryRunResult {
  finalStage: string;
  drop: boolean;
  dropReason?: string;
  stages: Array<{ stage: string; passed: boolean; detail: string }>;
  prunedPreview: unknown;
}

interface WorktreeItem {
  run_id: string;
  repo_slug: string;
  branch_name: string;
  worktree_path: string;
  status: string;
  dep_strategy: string | null;
}

const TIER_BADGE: Record<PolicyEvalResult['tier'], { label: string; cls: string }> = {
  TIER_0_ALLOW: {
    label: '零级放行（只读/安全）',
    cls: 'bg-emerald-950/70 text-emerald-300 border-emerald-700/60',
  },
  TIER_1_APPROVAL: {
    label: '一级审批（需人工确认）',
    cls: 'bg-amber-950/70 text-amber-300 border-amber-700/60',
  },
  TIER_2_DENY: {
    label: '二级硬拦截（永久禁止）',
    cls: 'bg-red-950/70 text-red-300 border-red-700/60',
  },
};

const WORKTREE_STATUS_LABEL: Record<string, string> = {
  ACTIVE: '活跃运行',
  PENDING_MERGE: '待合并',
  PR_OPENED: '已提 PR',
  ORPHANED_DIRTY: '脏孤儿目录',
  ORPHANED_CLEAN: '干净孤儿目录',
  REMOVED: '已清理',
};

export function SecurityAndWebhookTools() {
  const toast = useToast();
  const [tab, setTab] = useState<ToolTab>('seatbelt');

  // Seatbelt state
  const [sbBusy, setSbBusy] = useState(false);
  const [sbReport, setSbReport] = useState<SeatbeltReport | null>(null);

  // Policy eval state
  const [policyKind, setPolicyKind] = useState<'shell' | 'read_file' | 'write_file'>('shell');
  const [policyTarget, setPolicyTarget] = useState('cat ~/.ssh/id_ed25519');
  const [policyTainted, setPolicyTainted] = useState(false);
  const [policyBusy, setPolicyBusy] = useState(false);
  const [policyResult, setPolicyResult] = useState<PolicyEvalResult | null>(null);

  // Webhook dry-run state
  const [whSource, setWhSource] = useState('github');
  const [whPayload, setWhPayload] = useState(
    JSON.stringify({ action: 'opened', pull_request: { number: 42, title: '修复登录异常' } }, null, 2),
  );
  const [whBusy, setWhBusy] = useState(false);
  const [whResult, setWhResult] = useState<WebhookDryRunResult | null>(null);

  // Worktrees state
  const [worktrees, setWorktrees] = useState<WorktreeItem[]>([]);
  const [wtError, setWtError] = useState<string | null>(null);
  const [wtNotice, setWtNotice] = useState<string | null>(null);
  const [confirmForceRunId, setConfirmForceRunId] = useState<string | null>(null);

  const loadWorktrees = useCallback(async () => {
    setWtError(null);
    try {
      const res = await apiRequest<{ worktrees: WorktreeItem[] }>('/worktrees');
      setWorktrees(res.data.worktrees);
    } catch (err) {
      setWtError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    if (tab === 'worktrees') {
      void loadWorktrees();
    }
  }, [tab, loadWorktrees]);

  const runSelfTest = async () => {
    setSbBusy(true);
    try {
      const res = await apiRequest<SeatbeltReport>('/security/seatbelt-selftest', { method: 'POST' });
      setSbReport(res.data);
      if (res.data.ok) {
        toast.success('Seatbelt 4 项沙箱自检全部通过');
      } else {
        toast.warning('Seatbelt 自检发现未通过项', '请查看下方逐项检测详情。');
      }
    } catch (err) {
      toast.error('Seatbelt 自检执行失败', err instanceof Error ? err.message : String(err));
    } finally {
      setSbBusy(false);
    }
  };

  const runPolicyEval = async () => {
    if (!policyTarget.trim()) return;
    setPolicyBusy(true);
    try {
      const res = await apiRequest<PolicyEvalResult>('/policy/evaluate', {
        method: 'POST',
        body: { kind: policyKind, target: policyTarget.trim(), tainted: policyTainted },
      });
      setPolicyResult(res.data);
    } catch (err) {
      toast.error('策略试算失败', err instanceof Error ? err.message : String(err));
    } finally {
      setPolicyBusy(false);
    }
  };

  const runWebhookDryRun = async () => {
    setWhBusy(true);
    try {
      const res = await apiRequest<WebhookDryRunResult>('/webhooks/dry-run', {
        method: 'POST',
        body: {
          source: whSource,
          headers: { 'x-github-event': 'pull_request' },
          rawBody: whPayload,
        },
      });
      setWhResult(res.data);
    } catch (err) {
      toast.error('Webhook 沙盒试跑失败', err instanceof Error ? err.message : String(err));
    } finally {
      setWhBusy(false);
    }
  };

  const cleanupWorktree = async (runId: string, forceDeleteConfirmed: boolean) => {
    try {
      const res = await apiRequest<{
        removed: string[];
        orphanedDirty: Array<{ runId: string; patchPath: string }>;
      }>(`/worktrees/${encodeURIComponent(runId)}/cleanup`, {
        method: 'POST',
        body: { forceDeleteConfirmed },
      });
      if (res.data.orphanedDirty.length > 0) {
        const dirty = res.data.orphanedDirty[0]!;
        setWtNotice(`已保护脏目录并导出补丁备份至：${dirty.patchPath}（如需强制销毁请二次确认）`);
        toast.warning('检测到脏目录，已导出补丁备份', dirty.patchPath);
      } else if (res.data.removed.length > 0) {
        setWtNotice(`已安全清理 Worktree：${runId}`);
        toast.success('已安全清理 Worktree', runId);
      }
      await loadWorktrees();
    } catch (err) {
      toast.error('清理 Worktree 失败', err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section className="surface-card rounded-2xl p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-white">安全沙箱与 Webhook 排障工具箱</h3>
          <p className="text-xs text-slate-400 mt-0.5">
            零副作用验证 5 阶段 Webhook 管线、试算三级安全策略、执行 Seatbelt 4 项自检与清理孤儿 Worktree
          </p>
        </div>

        <SegmentedTabs
          value={tab}
          onChange={setTab}
          options={[
            { id: 'seatbelt', label: '沙箱自检', icon: <ShieldCheck className="w-3.5 h-3.5" /> },
            { id: 'policy', label: '策略试算', icon: <ShieldQuestion className="w-3.5 h-3.5" /> },
            { id: 'webhook', label: 'Webhook 沙盒', icon: <Webhook className="w-3.5 h-3.5" /> },
            { id: 'worktrees', label: 'Worktree 清理', icon: <FolderGit2 className="w-3.5 h-3.5" /> },
          ]}
        />
      </div>

      {tab === 'seatbelt' && (
        <div className="space-y-3">
          <button
            type="button"
            disabled={sbBusy}
            onClick={() => void runSelfTest()}
            className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
          >
            <Play className="w-3.5 h-3.5" />
            {sbBusy ? '正在运行 4 项内核自检...' : '一键运行 Seatbelt 4 项冒烟自检'}
          </button>

          {sbReport && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              {sbReport.checks.map((chk) => (
                <div
                  key={chk.id}
                  className={`rounded-xl border p-3 text-xs flex items-start gap-2.5 ${
                    chk.ok
                      ? 'border-emerald-800/60 bg-emerald-950/25'
                      : 'border-red-800/60 bg-red-950/25'
                  }`}
                >
                  {chk.ok ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                  ) : (
                    <XCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                  )}
                  <div>
                    <div className="font-semibold text-slate-100">{chk.name}</div>
                    <div className="text-slate-300 mt-0.5">{chk.detail}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'policy' && (
        <div className="space-y-3">
          <div className="flex flex-wrap gap-2 items-center">
            <select
              aria-label="策略操作类型"
              value={policyKind}
              onChange={(e) => setPolicyKind(e.target.value as 'shell' | 'read_file' | 'write_file')}
              className="rounded-xl bg-slate-950 border border-slate-700/80 px-3 py-2 text-xs text-slate-200"
            >
              <option value="shell">Shell 命令</option>
              <option value="read_file">读取文件</option>
              <option value="write_file">写入文件</option>
            </select>
            <input
              type="text"
              aria-label="策略试算目标命令或路径"
              value={policyTarget}
              onChange={(e) => setPolicyTarget(e.target.value)}
              placeholder="输入命令或文件路径，例如 cat ~/.ssh/id_ed25519"
              className="flex-1 min-w-[220px] rounded-xl bg-slate-950 border border-slate-700/80 px-3 py-2 text-xs font-mono text-slate-100"
            />
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-300 whitespace-nowrap">
              <input
                type="checkbox"
                checked={policyTainted}
                onChange={(e) => setPolicyTainted(e.target.checked)}
                className="accent-emerald-500"
              />
              外部不可信输入（tainted）
            </label>
            <button
              type="button"
              disabled={policyBusy || !policyTarget.trim()}
              onClick={() => void runPolicyEval()}
              className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white whitespace-nowrap transition-colors"
            >
              {policyBusy ? '试算中...' : '立即试算'}
            </button>
          </div>

          {policyResult && (
            <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3.5 text-xs space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className={`px-2 py-0.5 rounded-md border font-medium ${TIER_BADGE[policyResult.tier].cls}`}>
                  {TIER_BADGE[policyResult.tier].label}
                </span>
                <span className="font-mono text-slate-400">规则：{policyResult.ruleId}</span>
              </div>
              <div className="text-slate-200">{policyResult.reason}</div>
            </div>
          )}
        </div>
      )}

      {tab === 'webhook' && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Webhook 事件源"
              value={whSource}
              onChange={(e) => setWhSource(e.target.value)}
              className="rounded-xl bg-slate-950 border border-slate-700/80 px-3 py-1.5 text-xs text-slate-200"
            >
              <option value="github">GitHub</option>
              <option value="teambition">Teambition</option>
              <option value="generic">自定义源 (generic)</option>
            </select>
            <button
              type="button"
              disabled={whBusy}
              onClick={() => void runWebhookDryRun()}
              className="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white whitespace-nowrap transition-colors"
            >
              {whBusy ? '试跑中...' : '零副作用 5 阶段试跑'}
            </button>
          </div>
          <textarea
            aria-label="Webhook JSON 载荷"
            value={whPayload}
            onChange={(e) => setWhPayload(e.target.value)}
            rows={5}
            className="w-full rounded-xl bg-slate-950 border border-slate-700/80 p-3 font-mono text-xs text-slate-200"
          />
          {whResult && (
            <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3 space-y-2 text-xs">
              <div className="flex flex-wrap gap-2">
                {whResult.stages.map((s) => (
                  <span
                    key={s.stage}
                    className={`px-2 py-1 rounded-lg border font-mono ${
                      s.passed
                        ? 'border-emerald-800/60 bg-emerald-950/30 text-emerald-300'
                        : 'border-red-800/60 bg-red-950/30 text-red-300'
                    }`}
                  >
                    {s.stage}: {s.passed ? '通过' : '拦截'} ({s.detail})
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {tab === 'worktrees' && (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs text-slate-400 font-mono tabular-nums">
              共 {worktrees.length} 条隔离 Worktree 记录
            </span>
            <button
              type="button"
              onClick={() => void loadWorktrees()}
              className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 inline-flex items-center gap-1 whitespace-nowrap"
            >
              <RefreshCw className="w-3 h-3" />
              刷新
            </button>
          </div>

          {wtError && (
            <div className="rounded-xl border border-red-500/40 bg-red-950/35 px-3 py-2 text-xs text-red-200">
              加载 Worktree 列表失败：{wtError}
            </div>
          )}

          {wtNotice && (
            <div className="rounded-xl border border-amber-800/60 bg-amber-950/30 px-3 py-2 text-xs text-amber-200">
              {wtNotice}
            </div>
          )}

          {worktrees.length === 0 && !wtError ? (
            <div className="text-xs text-slate-400 text-center py-6">暂无 Worktree 隔离目录记录</div>
          ) : (
            <div className="divide-y divide-slate-800/70 rounded-xl border border-slate-800/80 overflow-hidden">
              {worktrees.map((wt) => (
                <div
                  key={wt.run_id}
                  className="p-3 flex flex-wrap items-center justify-between gap-2 text-xs bg-slate-950/50"
                >
                  <div className="space-y-0.5 min-w-0">
                    <div className="font-mono text-slate-200 truncate">
                      {wt.repo_slug} · {wt.branch_name}
                    </div>
                    <div className="text-[11px] text-slate-400 truncate font-mono">{wt.worktree_path}</div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span
                      className={`px-2 py-0.5 rounded-md font-medium text-[11px] whitespace-nowrap ${
                        wt.status === 'ORPHANED_DIRTY'
                          ? 'bg-amber-950/70 text-amber-200 border border-amber-600/40'
                          : 'bg-slate-800 text-slate-200'
                      }`}
                    >
                      {WORKTREE_STATUS_LABEL[wt.status] ?? wt.status}
                    </span>
                    {wt.status !== 'REMOVED' && (
                      <button
                        type="button"
                        onClick={() =>
                          wt.status === 'ORPHANED_DIRTY'
                            ? setConfirmForceRunId(wt.run_id)
                            : void cleanupWorktree(wt.run_id, false)
                        }
                        className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-red-900/70 text-red-200 inline-flex items-center gap-1 whitespace-nowrap transition-colors"
                      >
                        <Trash2 className="w-3 h-3" />
                        {wt.status === 'ORPHANED_DIRTY' ? '确认强删' : '安全清理'}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirmForceRunId !== null}
        title="确认强制销毁脏 Worktree"
        description={`该目录存在未提交或未推送代码，系统已为其导出 orphan_backup.patch 备份。确认已完成备份并强制删除 ${confirmForceRunId ?? ''}？`}
        confirmLabel="确认强制销毁"
        danger
        onConfirm={() => {
          const target = confirmForceRunId;
          setConfirmForceRunId(null);
          if (target) void cleanupWorktree(target, true);
        }}
        onCancel={() => setConfirmForceRunId(null)}
      />
    </section>
  );
}
