export function quotaDisplay(quotaPct: number | null, lastProbeAtMs: number, nowMs = Date.now()): {
  usedPct: number | null;
  remainingPct: number | null;
} {
  if (quotaPct === null || !Number.isFinite(quotaPct) || lastProbeAtMs <= 0 || nowMs - lastProbeAtMs > 10 * 60_000) {
    return { usedPct: null, remainingPct: null };
  }
  const usedPct = Math.max(0, Math.min(100, Math.round(quotaPct)));
  return { usedPct, remainingPct: 100 - usedPct };
}

export function quotaWindowLabel(provider: string, windowType: string): string {
  const providerName = provider === 'codex_cli' ? 'Codex' : provider === 'gemini_cli' ? 'Gemini' : provider;
  const windowName = windowType === '5h_rolling' ? '5 小时' : windowType === 'weekly' ? '周' : windowType === 'daily' ? '日' : windowType;
  return `${providerName} · ${windowName}窗口`;
}
