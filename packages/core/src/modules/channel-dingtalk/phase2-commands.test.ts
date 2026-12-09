import { describe, expect, it } from 'vitest';
import type { QuotaSnapshot } from '@powerstation/shared';
import { buildCostDashboardIntent } from './cost-formatter.js';
import { parseSlashCommand } from './slash-commands.js';

describe('T2.11 DingTalk /cost dashboard formatter & /model slash commands', () => {
  it('formats dual Pro CLI quota & API ledger cost into DashboardIntent', () => {
    const now = 1_700_000_000_000;
    const snap: QuotaSnapshot = {
      capturedAtMs: now,
      cli: {
        codex: {
          status: 'COOLDOWN',
          usedIn5hWindow: 12,
          usedInWeek: 45,
          cooldownUntilMs: now + 10 * 60_000,
        },
        gemini: {
          status: 'READY',
          usedToday: 8,
          cooldownUntilMs: null,
        },
      },
      api: {
        todayCostUsd: 0.425,
        dailySoftLimitUsd: 4.0,
        dailyHardLimitUsd: 5.0,
        cacheSavedTodayUsd: 0.18,
        budgetAlertLevel: 'NORMAL',
        byChannel: {},
      },
    };

    const intent = buildCostDashboardIntent(snap, 'today', now);
    expect(intent.viewMode).toBe('COST');
    expect(String(intent.payload['title'])).toContain('模型额度与成本总览');
    const body = String(intent.payload['bodyMarkdown']);
    expect(body).toContain('冷却中（剩余约 10 分钟）');
    expect(body).toContain('今日: 8 次');
    expect(body).toContain('$0.4250');
    expect(body).toContain('$0.1800');
    expect(body).toContain('5 小时：暂不可用');
    expect(body).toContain('周额度：暂不可用');
    const withWindows = buildCostDashboardIntent({
      ...snap,
      cli: { ...snap.cli, codex: { ...snap.cli.codex, windows: {
        fiveHour: { usedPct: 30, remainingPct: 70, resetAtMs: null, observedAtMs: now },
        weekly: { usedPct: 62.5, remainingPct: 37.5, resetAtMs: null, observedAtMs: now },
      } } },
    }, 'today', now);
    expect(String(withWindows.payload['bodyMarkdown'])).toContain('已用 30% · 剩余 70%');
    expect(String(withWindows.payload['bodyMarkdown'])).toContain('已用 62.5% · 剩余 37.5%');
  });

  it('parses /cost and /model slash commands accurately', () => {
    expect(parseSlashCommand('/cost')).toEqual({ command: 'cost', period: 'today' });
    expect(parseSlashCommand('/cost week')).toEqual({ command: 'cost', period: 'week' });
    expect(parseSlashCommand('/model codex_cli:auto')).toEqual({
      command: 'model',
      alias: 'codex_cli:auto',
    });
  });
});
