import { useCallback, useEffect, useState } from 'react';
import { BookOpen, Brain, Plus, RefreshCw, Search, Trash2, X } from 'lucide-react';
import { apiRequest } from '../lib/api';
import { ConfirmDialog } from './ConfirmDialog';
import { useToast } from './ui/Toast';

interface SkillItem {
  skillId: string;
  name: string;
  scope: string;
  description: string;
  riskTier: string;
  status: 'ACTIVE' | 'STALE';
  hitCount: number;
}

interface MemoryItem {
  id: number;
  source_type: string;
  category: string;
  title: string;
  content: string;
  effectiveDecayWeight: number;
}

export function SkillsAndMemoryPanel() {
  const toast = useToast();
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [skillsError, setSkillsError] = useState<string | null>(null);
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [memoriesError, setMemoriesError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [draftOpen, setDraftOpen] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [draftMarkdown, setDraftMarkdown] = useState('');
  const [draftBusy, setDraftBusy] = useState(false);
  const [skillStatus, setSkillStatus] = useState<string | null>(null);
  const [history, setHistory] = useState<Record<string, Array<{ sha: string; subject: string }>>>({});
  const [pendingDeleteMemory, setPendingDeleteMemory] = useState<MemoryItem | null>(null);
  const [deletingMemory, setDeletingMemory] = useState(false);

  const loadSkills = useCallback(async () => {
    setSkillsError(null);
    try {
      const res = await apiRequest<{ skills: SkillItem[] }>('/skills');
      setSkills(res.data.skills);
    } catch (err) {
      setSkillsError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const loadMemories = useCallback(async (q: string) => {
    setMemoriesError(null);
    try {
      const qs = q.trim() ? `?q=${encodeURIComponent(q.trim())}` : '';
      const res = await apiRequest<{ items: MemoryItem[] }>(`/memory/fts${qs}`);
      setMemories(res.data.items);
    } catch (err) {
      setMemoriesError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void loadSkills();
    void loadMemories('');
  }, [loadSkills, loadMemories]);

  const executeDeleteMemory = async () => {
    if (!pendingDeleteMemory) return;
    const target = pendingDeleteMemory;
    setDeletingMemory(true);
    try {
      await apiRequest(`/memory/fts/${target.id}`, { method: 'DELETE' });
      setPendingDeleteMemory(null);
      toast.success('已删除长期记忆条目', target.title);
      await loadMemories(query);
    } catch (err) {
      toast.error('删除记忆失败', err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingMemory(false);
    }
  };

  const handleDraft = async () => {
    if (!draftName.trim() || !draftMarkdown.trim()) {
      toast.warning('请填写完整的 Skill 名称与 Markdown 草案内容');
      return;
    }
    setDraftBusy(true);
    setSkillStatus('正在校验草案并生成审批 Diff...');
    try {
      const res = await apiRequest<{ approvalId: string; diff: string }>('/skills/drafts', {
        method: 'POST',
        body: { scope: 'global', name: draftName.trim(), markdown: draftMarkdown },
      });
      setSkillStatus(`已提交 Tier 1 审批 ${res.data.approvalId}。审批后才会写入。\n${res.data.diff}`);
      toast.success('Skill 草案已提交审批', `审批编号 ${res.data.approvalId}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setSkillStatus(`提交失败：${message}`);
      toast.error('提交 Skill 草案失败', message);
    } finally {
      setDraftBusy(false);
    }
  };

  const loadHistory = async (s: SkillItem) => {
    try {
      const res = await apiRequest<{ history: Array<{ sha: string; subject: string }> }>(
        `/skills/${s.scope}/${s.name}/history`,
      );
      setHistory((prev) => ({ ...prev, [s.skillId]: res.data.history }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setSkillStatus(`读取版本失败：${message}`);
      toast.error('读取 Skill 版本历史失败', message);
    }
  };

  const requestRollback = async (s: SkillItem, commitSha: string) => {
    try {
      const res = await apiRequest<{ approvalId: string }>(`/skills/${s.scope}/${s.name}/rollback`, {
        method: 'POST',
        body: { commitSha },
      });
      setSkillStatus(`已发起回滚审批 ${res.data.approvalId}；批准后生效。`);
      toast.success('已发起 Skill 回滚审批', `审批编号 ${res.data.approvalId}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setSkillStatus(`回滚申请失败：${message}`);
      toast.error('回滚申请失败', message);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      {/* Skills Workshop */}
      <section className="surface-card rounded-2xl p-5 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <BookOpen className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>Skills 技能工坊（{skills.length}）</span>
          </div>
          <button
            type="button"
            onClick={() => setDraftOpen((v) => !v)}
            className="px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-medium text-white inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
          >
            {draftOpen ? <X className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
            {draftOpen ? '收起草案表单' : '创建 Skill 草案'}
          </button>
        </div>

        {draftOpen && (
          <div className="space-y-2.5 rounded-xl border border-slate-800 bg-slate-950/60 p-3.5 text-xs animate-fade-in">
            <div className="text-slate-200 font-medium">显式创建 Skill 草案（需 Tier 1 审批）</div>
            <input
              aria-label="Skill 英文名称"
              value={draftName}
              onChange={(e) => setDraftName(e.target.value)}
              placeholder="英文 Skill 名称（如 deploy-checklist）"
              className="w-full rounded-lg bg-slate-900 border border-slate-700 px-2.5 py-1.5 text-slate-200 font-mono"
            />
            <textarea
              aria-label="Skill Markdown 内容"
              value={draftMarkdown}
              onChange={(e) => setDraftMarkdown(e.target.value)}
              placeholder={'---\nname: example-skill\ndescription: 描述\nscope: global\nrisk_tier: tier1\n---\n执行步骤'}
              rows={5}
              className="w-full rounded-lg bg-slate-900 border border-slate-700 px-2.5 py-1.5 text-slate-200 font-mono"
            />
            <button
              type="button"
              disabled={draftBusy}
              onClick={() => void handleDraft()}
              className="rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-3.5 py-1.5 font-medium text-white whitespace-nowrap transition-colors"
            >
              {draftBusy ? '提交中...' : '生成 Diff 并申请审批'}
            </button>
          </div>
        )}

        {skillStatus && (
          <pre className="whitespace-pre-wrap break-all rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs text-slate-200 max-h-48 overflow-auto font-mono">
            {skillStatus}
          </pre>
        )}

        {skillsError ? (
          <div className="rounded-xl border border-red-500/40 bg-red-950/35 p-3 text-xs text-red-200 flex items-center justify-between gap-2">
            <span>加载 Skills 失败：{skillsError}</span>
            <button
              type="button"
              onClick={() => void loadSkills()}
              className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 inline-flex items-center gap-1 whitespace-nowrap"
            >
              <RefreshCw className="w-3 h-3" />
              重试
            </button>
          </div>
        ) : skills.length === 0 ? (
          <div className="text-xs text-slate-400 text-center py-8">
            暂无已安装的 Skill，可点击右上角「创建 Skill 草案」或在钉钉发送 `/skill create` 新增。
          </div>
        ) : (
          <div className="space-y-2">
            {skills.map((s) => (
              <div
                key={s.skillId}
                className="rounded-xl border border-slate-800/80 bg-slate-950/60 p-3 text-xs space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono font-semibold text-slate-100 truncate">{s.name}</span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] border whitespace-nowrap ${
                      s.status === 'ACTIVE'
                        ? 'bg-emerald-950/70 text-emerald-300 border-emerald-700/60'
                        : 'bg-slate-800 text-slate-300 border-slate-700'
                    }`}
                  >
                    {s.status === 'ACTIVE' ? '活跃' : '已过期 (STALE)'}
                  </span>
                </div>
                <div className="text-slate-300">{s.description}</div>
                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <span className="text-[11px] font-mono text-slate-400 tabular-nums">
                    作用域：{s.scope} · 风险：{s.riskTier} · 命中：{s.hitCount} 次
                  </span>
                  <button
                    type="button"
                    onClick={() => void loadHistory(s)}
                    className="text-emerald-300 hover:text-emerald-200 whitespace-nowrap"
                  >
                    查看 Git 版本
                  </button>
                </div>
                {history[s.skillId]?.map((entry) => (
                  <div
                    key={entry.sha}
                    className="flex items-center justify-between gap-2 text-[11px] text-slate-300 pt-1 border-t border-slate-800/70"
                  >
                    <span className="truncate font-mono" title={entry.sha}>
                      {entry.sha.slice(0, 8)} · {entry.subject}
                    </span>
                    <button
                      type="button"
                      onClick={() => void requestRollback(s, entry.sha)}
                      className="shrink-0 text-amber-300 hover:text-amber-200 whitespace-nowrap"
                    >
                      申请回滚
                    </button>
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* FTS5 Long-Term Memory */}
      <section className="surface-card rounded-2xl p-5 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <Brain className="w-4 h-4 text-sky-400 shrink-0" />
            <span>FTS5 长期经验记忆（60 天衰减）</span>
          </div>
          <div className="flex items-center gap-1.5 w-full sm:w-auto">
            <input
              type="text"
              aria-label="检索长期记忆关键词"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void loadMemories(query);
              }}
              placeholder="检索记忆关键词..."
              className="flex-1 sm:w-44 rounded-lg bg-slate-950 border border-slate-700/80 px-2.5 py-1 text-xs text-slate-200"
            />
            <button
              type="button"
              aria-label="搜索长期记忆"
              onClick={() => void loadMemories(query)}
              className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 shrink-0"
            >
              <Search className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {memoriesError ? (
          <div className="rounded-xl border border-red-500/40 bg-red-950/35 p-3 text-xs text-red-200 flex items-center justify-between gap-2">
            <span>加载长期记忆失败：{memoriesError}</span>
            <button
              type="button"
              onClick={() => void loadMemories(query)}
              className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 inline-flex items-center gap-1 whitespace-nowrap"
            >
              <RefreshCw className="w-3 h-3" />
              重试
            </button>
          </div>
        ) : memories.length === 0 ? (
          <div className="text-xs text-slate-400 text-center py-8">
            {query.trim() ? `未找到与「${query.trim()}」匹配的长期记忆` : '暂无高价值长期记忆条目'}
          </div>
        ) : (
          <div className="space-y-2 max-h-80 overflow-y-auto">
            {memories.map((m) => (
              <div
                key={m.id}
                className="rounded-xl border border-slate-800/80 bg-slate-950/60 p-3 text-xs space-y-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-100">{m.title}</span>
                  <button
                    type="button"
                    onClick={() => setPendingDeleteMemory(m)}
                    className="text-slate-400 hover:text-red-400 p-1 rounded transition-colors shrink-0"
                    title="删除此条记忆"
                    aria-label={`删除记忆 ${m.title}`}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div className="text-slate-300 line-clamp-2">{m.content}</div>
                <div className="text-[11px] font-mono text-slate-400 tabular-nums">
                  来源：{m.source_type} · 衰减权重：{Math.round(m.effectiveDecayWeight * 100)}%
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <ConfirmDialog
        open={pendingDeleteMemory !== null}
        title="确认删除此条长期记忆？"
        description={`将从 SQLite FTS5 记忆库中永久移除「${pendingDeleteMemory?.title ?? ''}」，删除后无法撤销。`}
        confirmLabel="确认删除"
        danger
        busy={deletingMemory}
        onConfirm={() => void executeDeleteMemory()}
        onCancel={() => setPendingDeleteMemory(null)}
      />
    </div>
  );
}
