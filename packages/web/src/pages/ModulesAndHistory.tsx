import { LiveLogTail } from '../components/LiveLogTail';

export function ModulesAndHistory() {
  return (
    <div className="space-y-4">
      <div className="surface-card rounded-2xl p-4">
        <h2 className="text-sm font-semibold text-white">脱敏日志流与模块排障</h2>
        <p className="text-xs text-slate-400 mt-1">
          支持按模块与日志级别实时筛选，可一键开启 15 分钟限时调试日志（到期自动恢复普通级别，全程前置脱敏）。
        </p>
      </div>
      <LiveLogTail />
    </div>
  );
}
