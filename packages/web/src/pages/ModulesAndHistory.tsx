import { LiveLogTail } from '../components/LiveLogTail';

export function ModulesAndHistory() {
  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4">
        <h2 className="text-sm font-semibold text-white">Logs & Skills 排障与安全审计</h2>
        <p className="text-xs text-slate-400 mt-1">
          Phase 1 提供实时脱敏 Live Tail 日志与模块级限时 Debug；Skills 工坊与调用瀑布流将在 Phase 4 扩展。
        </p>
      </div>
      <LiveLogTail />
    </div>
  );
}
