import { LiveLogTail } from '../components/LiveLogTail';
import { SecurityAndWebhookTools } from '../components/SecurityAndWebhookTools';
import { SkillsAndMemoryPanel } from '../components/SkillsAndMemoryPanel';

export function ModulesAndHistory() {
  return (
    <div className="space-y-4">
      <div className="surface-card rounded-2xl p-4">
        <h2 className="text-sm font-semibold text-white">脱敏日志流、Skills 工坊与安全排障</h2>
        <p className="text-xs text-slate-400 mt-1">
          支持实时脱敏日志与 15 分钟调试模式、Skills 与 FTS5 长期记忆治理、一键脱敏诊断包导出、Seatbelt 4 项自检、策略试算与孤儿 Worktree 安全清理。
        </p>
      </div>
      <SkillsAndMemoryPanel />
      <SecurityAndWebhookTools />
      <LiveLogTail />
    </div>
  );
}
