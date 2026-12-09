import { useCallback, useEffect, useState } from 'react';
import { BookOpen, Brain, Download, Search, Trash2 } from 'lucide-react';
import { apiRequest } from '../lib/api';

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
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [query, setQuery] = useState('');
  const [diagStatus, setDiagStatus] = useState<string | null>(null);

  const loadSkills = useCallback(async () => {
    try {
      const res = await apiRequest<{ skills: SkillItem[] }>('/skills');
      setSkills(res.data.skills);
    } catch {
      setSkills([]);
    }
  }, []);

  const loadMemories = useCallback(async (q: string) => {
    try {
      const qs = q.trim() ? `?q=${encodeURIComponent(q.trim())}` : '';
      const res = await apiRequest<{ items: MemoryItem[] }>(`/memory/fts${qs}`);
      setMemories(res.data.items);
    } catch {
      setMemories([]);
    }
  }, []);

  useEffect(() => {
    void loadSkills();
    void loadMemories('');
  }, [loadSkills, loadMemories]);

  const handleDeleteMemory = async (id: number) => {
    await apiRequest(`/memory/fts/${id}`, { method: 'DELETE' });
    await loadMemories(query);
  };

  const handleExportDiag = async () => {
    setDiagStatus('正在执行二次脱敏并打包诊断包...');
    try {
      const res = await apiRequest<{ bundleDir: string; manifest: { files: unknown[] } }>(
        '/diagnostics/bundle',
        { method: 'POST', body: { runIds: [] } },
      );
      setDiagStatus(`✅ 已生成二次脱敏诊断包（${res.data.manifest.files.length} 个文件）：${res.data.bundleDir}`);
    } catch (err) {
      setDiagStatus(`❌ 导出失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      {/* Skills Workshop */}
      <section className="surface-card rounded-2xl p-5 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <BookOpen className="w-4 h-4 text-emerald-400" />
            Skills 技能工坊（{skills.length}）
          </div>
          <button
            type="button"
            onClick={() => void handleExportDiag()}
            className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 inline-flex items-center gap-1.5"
          >
            <Download className="w-3.5 h-3.5" />
            导出脱敏诊断包
          </button>
        </div>

        {diagStatus && (
          <div className="rounded-xl border border-slate-800 bg-slate-950/70 px-3 py-2 text-xs font-mono text-slate-200 break-all">
            {diagStatus}
          </div>
        )}

        <div className="space-y-2">
          {skills.map((s) => (
            <div
              key={s.skillId}
              className="rounded-xl border border-slate-800/80 bg-slate-950/60 p-3 text-xs space-y-1"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono font-semibold text-slate-100">{s.name}</span>
                <span
                  className={`px-2 py-0.5 rounded-full text-[10px] border ${
                    s.status === 'ACTIVE'
                      ? 'bg-emerald-950/70 text-emerald-300 border-emerald-700/60'
                      : 'bg-slate-800 text-slate-400 border-slate-700'
                  }`}
                >
                  {s.status === 'ACTIVE' ? '活跃' : '已过期 (STALE)'}
                </span>
              </div>
              <div className="text-slate-400">{s.description}</div>
              <div className="text-[11px] font-mono text-slate-500">
                作用域：{s.scope} · 风险：{s.riskTier} · 命中：{s.hitCount} 次
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* FTS5 Long-Term Memory */}
      <section className="surface-card rounded-2xl p-5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <Brain className="w-4 h-4 text-sky-400" />
            FTS5 长期经验记忆（60 天衰减）
          </div>
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void loadMemories(query);
              }}
              placeholder="检索记忆关键词..."
              className="rounded-lg bg-slate-950 border border-slate-700/80 px-2.5 py-1 text-xs text-slate-200 w-40"
            />
            <button
              type="button"
              onClick={() => void loadMemories(query)}
              className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200"
            >
              <Search className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {memories.length === 0 ? (
          <div className="text-xs text-slate-500 text-center py-8">暂无高价值长期记忆条目</div>
        ) : (
          <div className="space-y-2 max-h-72 overflow-y-auto">
            {memories.map((m) => (
              <div
                key={m.id}
                className="rounded-xl border border-slate-800/80 bg-slate-950/60 p-3 text-xs space-y-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-100">{m.title}</span>
                  <button
                    type="button"
                    onClick={() => void handleDeleteMemory(m.id)}
                    className="text-slate-500 hover:text-red-400"
                    title="删除此条记忆"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div className="text-slate-300 line-clamp-2">{m.content}</div>
                <div className="text-[10px] font-mono text-slate-500">
                  来源：{m.source_type} · 衰减权重：{Math.round(m.effectiveDecayWeight * 100)}%
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
