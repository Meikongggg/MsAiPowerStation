import { LiveLogTail } from '../components/LiveLogTail';
import { SecurityAndWebhookTools } from '../components/SecurityAndWebhookTools';

export function ModulesAndHistory() {
  return (
    <div className="space-y-4">
      <div className="surface-card rounded-2xl p-4">
        <h2 className="text-sm font-semibold text-white">脱敏日志流与安全排障</h2>
        <p className="text-xs text-slate-400 mt-1">
          支持按模块与日志级别实时筛选、15 分钟限时调试日志，以及 Seatbelt 4 项自检、策略试算、Webhook 5 阶段沙盒与孤儿 Worktree 安全清理。
        </p>
      </div>
      <SecurityAndWebhookTools />
      <LiveLogTail />
    </div>
  );
}
