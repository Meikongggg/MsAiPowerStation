import { formatShortId, HubError } from '@powerstation/shared';
import type { SessionsDao } from '../db/index.js';

export interface ActiveSessionBrief {
  sessionId: string;
  shortIdLabel: string | null;
  title: string;
  status: string;
  isLiveRunning: boolean;
  updatedAtMs: number;
}

export interface SessionSnapshotView {
  sessionId: string;
  shortIdLabel: string | null;
  title: string;
  status: string;
  scope: 'state' | 'recent_turns' | 'diff' | 'artifact';
  isLiveSnapshot: boolean;
  summaryText: string;
}

export function listActiveSessionsSummary(
  sessionsDao: SessionsDao,
  activeRunSessionIds: Set<string>,
  limit = 20,
): ActiveSessionBrief[] {
  return sessionsDao
    .listSessions(limit)
    .filter((s) => s.status !== 'ARCHIVED')
    .map((s) => ({
      sessionId: s.session_id,
      shortIdLabel: formatShortId(s.short_id),
      title: s.title,
      status: s.status,
      isLiveRunning: activeRunSessionIds.has(s.session_id),
      updatedAtMs: s.updated_at_ms,
    }));
}

/**
 * T2.9 跨会话只读桥接（FR-AR-03）：
 * 按 `#shortId` 或 `sessionId` 非阻塞读取目标会话摘要（严格控制在 ~500-1000 tokens 内）。
 */
export function readSessionSnapshot(
  sessionsDao: SessionsDao,
  activeRunSessionIds: Set<string>,
  sessionRef: string,
  scope: 'state' | 'recent_turns' | 'diff' | 'artifact' = 'state',
): SessionSnapshotView {
  const trimmed = sessionRef.trim();
  const shortMatch = trimmed.match(/^#?(\d+)$/);
  const session = shortMatch?.[1]
    ? sessionsDao.getByShortId(Number.parseInt(shortMatch[1], 10))
    : sessionsDao.getById(trimmed);

  if (!session) {
    throw new HubError('AR_ARTIFACT_NOT_FOUND', `Session "${sessionRef}" not found`, 404);
  }

  const isLiveSnapshot = activeRunSessionIds.has(session.session_id);
  const runs = sessionsDao
    .listTaskRuns(20)
    .filter((r) => r.session_id === session.session_id);
  const latestRun = runs[0];
  const msgs = sessionsDao.listActiveMessages(session.session_id);

  let summaryText = '';
  if (scope === 'recent_turns') {
    const tail = msgs.slice(-6).map((m) => `[${m.role}] ${m.blocks_json.slice(0, 260)}`);
    summaryText = tail.join('\n') || '暂无近期对话';
  } else {
    const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant');
    const parts = [
      `Session: ${formatShortId(session.short_id) ?? session.session_id} (${session.title})`,
      `Status: ${session.status}${isLiveSnapshot ? ' [LIVE RUNNING]' : ''}`,
      latestRun ? `Latest Run: ${latestRun.run_id} (${latestRun.status})` : 'Latest Run: none',
      lastAssistant ? `Latest Output: ${lastAssistant.blocks_json.slice(0, 600)}` : 'Latest Output: none',
    ];
    summaryText = parts.join('\n');
  }

  if (summaryText.length > 3600) {
    summaryText = summaryText.slice(0, 3597) + '...';
  }

  return {
    sessionId: session.session_id,
    shortIdLabel: formatShortId(session.short_id),
    title: session.title,
    status: session.status,
    scope,
    isLiveSnapshot,
    summaryText,
  };
}
