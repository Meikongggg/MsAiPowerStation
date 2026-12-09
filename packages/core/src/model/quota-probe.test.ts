import { describe, expect, it } from 'vitest';
import { parseAgyUsage, parseCodexRateLimits } from './quota-probe.js';

describe('CLI authoritative quota probes', () => {
  const now = 1_800_000_000_000;

  it('maps Codex windows by duration, including weekly-only Pro responses', () => {
    const both = parseCodexRateLimits({ rateLimits: {
      primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_800_001_000 },
      secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1_800_002_000 },
    } }, now);
    expect(both.fiveHour).toMatchObject({ usedPct: 25, remainingPct: 75, resetAtMs: 1_800_001_000_000 });
    expect(both.weekly).toMatchObject({ usedPct: 60, remainingPct: 40 });
    const weeklyOnly = parseCodexRateLimits({ rateLimits: {
      primary: { usedPercent: 35, windowDurationMins: 10080 }, secondary: null,
    } }, now);
    expect(weeklyOnly.fiveHour).toBeNull();
    expect(weeklyOnly.weekly?.remainingPct).toBe(65);
    expect(parseCodexRateLimits({ rateLimits: { primary: { usedPercent: 120, windowDurationMins: 300 } } }).fiveHour).toBeNull();
  });

  it('uses only Gemini group buckets and converts remaining fraction to used percent', () => {
    const data = parseAgyUsage({ status: 'SUCCESS', command: { data: { groups: [
      { name: 'Claude and GPT models', buckets: [{ window: '5h', remaining_fraction: 0.1 }] },
      { name: 'Gemini Models', buckets: [
        { window: '5h', remaining_fraction: 0.8, reset_time: '2027-01-01T00:00:00Z' },
        { window: 'weekly', remaining_fraction: 0.625, reset_time: '1970-01-01T00:00:00Z' },
      ] },
    ] } } }, now);
    expect(data.fiveHour).toMatchObject({ usedPct: 20, remainingPct: 80 });
    expect(data.weekly).toMatchObject({ usedPct: 37.5, remainingPct: 62.5, resetAtMs: null });
    expect(parseAgyUsage({ status: 'ERROR' }).weekly).toBeNull();
  });
});
