import type { DashboardIntent, QuotaSnapshot } from '@powerstation/shared';

function formatWindow(window: { usedPct: number; remainingPct: number; resetAtMs: number | null; observedAtMs: number } | null | undefined): string {
  if (!window) return '暂不可用（平台未提供或探测失败）';
  const pct = (n: number) => `${Number(n.toFixed(1))}%`;
  const time = (ms: number) => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(ms);
  const reset = window.resetAtMs
    ? ` · 重置：${time(window.resetAtMs)}`
    : '';
  return `已用 ${pct(window.usedPct)} · 剩余 ${pct(window.remainingPct)}${reset} · 采集：${time(window.observedAtMs)}`;
}

function formatCooldown(cooldownUntilMs: number | null, nowMs = Date.now()): string {
  if (!cooldownUntilMs || cooldownUntilMs <= nowMs) return '正常';
  const remainMin = Math.max(1, Math.ceil((cooldownUntilMs - nowMs) / 60_000));
  return `冷却中（剩余约 ${remainMin} 分钟）`;
}

/**
 * T2.11 钉钉 `/cost` 实时账单与双 Pro CLI 额度面板格式化器（FR-MR-06 / FR-DT-05）
 */
export function buildCostDashboardIntent(
  snapshot: QuotaSnapshot,
  period: 'today' | 'week' = 'today',
  nowMs = Date.now(),
): DashboardIntent {
  const codexStatus =
    snapshot.cli.codex.status === 'READY'
      ? `✅ 就绪 (5h: ${snapshot.cli.codex.usedIn5hWindow} 次 / 周: ${snapshot.cli.codex.usedInWeek} 次)`
      : snapshot.cli.codex.status === 'COOLDOWN'
        ? `⏳ ${formatCooldown(snapshot.cli.codex.cooldownUntilMs, nowMs)}`
        : '⚪ 未启用/未安装';

  const geminiStatus =
    snapshot.cli.gemini.status === 'READY'
      ? `✅ 就绪 (今日: ${snapshot.cli.gemini.usedToday} 次)`
      : snapshot.cli.gemini.status === 'COOLDOWN'
        ? `⏳ ${formatCooldown(snapshot.cli.gemini.cooldownUntilMs, nowMs)}`
        : '⚪ 未启用/未安装';

  const alertBadge =
    snapshot.api.budgetAlertLevel === 'LIMIT_100'
      ? '🔴 已触发硬上限熔断（仅放行 CLI / L1）'
      : snapshot.api.budgetAlertLevel === 'WARN_80'
        ? '🟠 已达 80% 软预警'
        : '🟢 预算正常';

  const bodyMarkdown = [
    '### 双 Pro 订阅池（$0 额外边际费）',
    `- **Codex CLI (ChatGPT Pro)**：${codexStatus}`,
    `  - 5 小时：${formatWindow(snapshot.cli.codex.windows?.fiveHour)}`,
    `  - 周额度：${formatWindow(snapshot.cli.codex.windows?.weekly)}`,
    `- **Gemini CLI (Google AI Pro)**：${geminiStatus}`,
    `  - 5 小时：${formatWindow(snapshot.cli.gemini.windows?.fiveHour)}`,
    `  - 周额度：${formatWindow(snapshot.cli.gemini.windows?.weekly)}`,
    '- **数据说明**：百分比仅展示 10 分钟内的真实快照；调用次数是本机辅助计数。',
    '',
    `### 原厂按量 API 账单（${period === 'week' ? '近 7 日' : '今日'}）`,
    `- **累计消费**：\`$${snapshot.api.todayCostUsd.toFixed(4)}\` / 软上限 \`$${snapshot.api.dailySoftLimitUsd.toFixed(2)}\` / 硬上限 \`$${snapshot.api.dailyHardLimitUsd.toFixed(2)}\``,
    `- **Prompt Cache 节省**：\`$${snapshot.api.cacheSavedTodayUsd.toFixed(4)}\``,
    `- **预算状态**：${alertBadge}`,
  ].join('\n');

  return {
    viewMode: 'COST',
    period,
    payload: {
      title: `💰 模型额度与成本总览 (${period === 'week' ? '本周' : '今日'})`,
      bodyMarkdown,
      metrics: [
        { label: 'Codex 5h 剩余', value: snapshot.cli.codex.windows?.fiveHour ? `${Number(snapshot.cli.codex.windows.fiveHour.remainingPct.toFixed(1))}%` : '暂不可用' },
        { label: 'Codex 周剩余', value: snapshot.cli.codex.windows?.weekly ? `${Number(snapshot.cli.codex.windows.weekly.remainingPct.toFixed(1))}%` : '暂不可用' },
        { label: 'Gemini 5h 剩余', value: snapshot.cli.gemini.windows?.fiveHour ? `${Number(snapshot.cli.gemini.windows.fiveHour.remainingPct.toFixed(1))}%` : '暂不可用' },
        { label: 'Gemini 周剩余', value: snapshot.cli.gemini.windows?.weekly ? `${Number(snapshot.cli.gemini.windows.weekly.remainingPct.toFixed(1))}%` : '暂不可用' },
        { label: 'API 消费', value: `$${snapshot.api.todayCostUsd.toFixed(4)}` },
        { label: 'Cache 节省', value: `$${snapshot.api.cacheSavedTodayUsd.toFixed(4)}` },
      ],
    },
  };
}
