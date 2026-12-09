import { useState } from 'react';
import { BookOpen, Download, ShieldCheck, Terminal } from 'lucide-react';
import { LiveLogTail } from '../components/LiveLogTail';
import { SecurityAndWebhookTools } from '../components/SecurityAndWebhookTools';
import { SkillsAndMemoryPanel } from '../components/SkillsAndMemoryPanel';
import { SegmentedTabs } from '../components/ui/Controls';
import { useToast } from '../components/ui/Toast';
import { apiRequest } from '../lib/api';

type LogsSubTab = 'logs' | 'knowledge' | 'security';

export function ModulesAndHistory() {
  const toast = useToast();
  const [subTab, setSubTab] = useState<LogsSubTab>('logs');
  const [diagBusy, setDiagBusy] = useState(false);
  const [diagStatus, setDiagStatus] = useState<{ kind: 'success' | 'error'; text: string } | null>(
    null,
  );

  const handleExportDiag = async () => {
    setDiagBusy(true);
    setDiagStatus(null);
    try {
      const res = await apiRequest<{ bundleDir: string; manifest: { files: unknown[] } }>(
        '/diagnostics/bundle',
        { method: 'POST', body: { runIds: [] } },
      );
      const text = `已生成二次脱敏诊断包（${res.data.manifest.files.length} 个文件）：${res.data.bundleDir}`;
      setDiagStatus({ kind: 'success', text });
      toast.success('脱敏诊断包已生成', `${res.data.manifest.files.length} 个文件已打包`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setDiagStatus({ kind: 'error', text: `导出失败：${message}` });
      toast.error('导出诊断包失败', message);
    } finally {
      setDiagBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="surface-card rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-white">日志排障、知识治理与安全工具箱</h2>
          <p className="text-xs text-slate-400 mt-0.5">
            按任务场景分区查看脱敏日志流、Skills 工坊与长期记忆、安全沙箱及 Webhook 排障工具
          </p>
        </div>

        <SegmentedTabs
          value={subTab}
          onChange={setSubTab}
          options={[
            { id: 'logs', label: '实时日志与诊断', icon: <Terminal className="w-3.5 h-3.5" /> },
            { id: 'knowledge', label: 'Skills 与记忆', icon: <BookOpen className="w-3.5 h-3.5" /> },
            { id: 'security', label: '安全与排障工具', icon: <ShieldCheck className="w-3.5 h-3.5" /> },
          ]}
        />
      </div>

      {subTab === 'logs' && (
        <div className="space-y-4">
          <section className="surface-card rounded-2xl p-4 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-white">一键导出二次脱敏诊断包</h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  自动打包近期日志、配置快照与模块健康态，经 SecretRedactor 二次扫描确认零密钥泄露
                </p>
              </div>
              <button
                type="button"
                disabled={diagBusy}
                onClick={() => void handleExportDiag()}
                className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-medium text-white inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
              >
                <Download className="w-3.5 h-3.5" />
                {diagBusy ? '正在打包脱敏...' : '导出脱敏诊断包'}
              </button>
            </div>

            {diagStatus && (
              <div
                className={`rounded-xl border px-3 py-2 text-xs font-mono break-all ${
                  diagStatus.kind === 'error'
                    ? 'border-red-700/60 bg-red-950/35 text-red-200'
                    : 'border-emerald-700/50 bg-emerald-950/30 text-emerald-200'
                }`}
              >
                {diagStatus.text}
              </div>
            )}
          </section>

          <LiveLogTail />
        </div>
      )}

      {subTab === 'knowledge' && <SkillsAndMemoryPanel />}

      {subTab === 'security' && <SecurityAndWebhookTools />}
    </div>
  );
}
