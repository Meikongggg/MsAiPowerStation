import { describe, expect, it } from 'vitest';
import { quotaDisplay, quotaWindowLabel } from './quota-display';

describe('quota display', () => {
  it('uses 0–100 percentage units and does not present stale or unknown readings as zero', () => {
    const now = 1_800_000_000_000;
    expect(quotaDisplay(25, now, now)).toEqual({ usedPct: 25, remainingPct: 75 });
    expect(quotaDisplay(55, now, now)).toEqual({ usedPct: 55, remainingPct: 45 });
    expect(quotaDisplay(100, now, now)).toEqual({ usedPct: 100, remainingPct: 0 });
    expect(quotaDisplay(null, now, now).usedPct).toBeNull();
    expect(quotaDisplay(55, now - 11 * 60_000, now).usedPct).toBeNull();
    expect(quotaWindowLabel('codex_cli', '5h_rolling')).toBe('Codex · 5 小时窗口');
    expect(quotaWindowLabel('codex_cli', 'weekly')).toBe('Codex · 周窗口');
  });
});
