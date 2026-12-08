import type { InboundMessage } from '@powerstation/shared';
import type { SessionRow, SessionsDao } from '../../db/index.js';

export interface RouteResult {
  sessionId: string;
  priority: 'P1_CARD_OR_THREAD' | 'P2_REPLY' | 'P3_EXPLICIT_OR_FOCUS' | 'P4_MAIN_FALLBACK';
  cleanedText: string;
  archivedWarning?: boolean;
}

/**
 * FR-DT-03 四级防串台会话路由器：
 * P1 卡片回调/原生话题 -> P2 引用回复 -> P3 显式 @#id / #id 或 /focus 焦点 -> P4 chat:main 兜底
 */
export class DingTalkSessionRouter {
  private readonly sessionsDao: SessionsDao;
  private readonly focusBySpace = new Map<string, string>();

  constructor(sessionsDao: SessionsDao) {
    this.sessionsDao = sessionsDao;
  }

  setFocus(spaceId: string, sessionId: string | null): void {
    if (sessionId === null) {
      this.focusBySpace.delete(spaceId);
    } else {
      this.focusBySpace.set(spaceId, sessionId);
    }
  }

  getFocus(spaceId: string): string | undefined {
    return this.focusBySpace.get(spaceId);
  }

  routeInboundMessage(msg: InboundMessage, cardId?: string): RouteResult {
    // P1: Card callback or native thread
    if (cardId) {
      const byCard = this.sessionsDao.findSessionByCardId(msg.channelId, cardId);
      if (byCard) {
        return this.formatResult(byCard, 'P1_CARD_OR_THREAD', msg.text);
      }
    }
    if (msg.threadId) {
      const byThread = this.sessionsDao.findSessionByThreadId(
        msg.channelId,
        msg.spaceId,
        msg.threadId,
      );
      if (byThread) {
        return this.formatResult(byThread, 'P1_CARD_OR_THREAD', msg.text);
      }
    }

    // P2: Replied message ID
    if (msg.repliedMsgId) {
      const byReply = this.sessionsDao.findSessionByMsgId(msg.channelId, msg.repliedMsgId);
      if (byReply) {
        return this.formatResult(byReply, 'P2_REPLY', msg.text);
      }
    }

    // P3: Explicit @#id / #id prefix or /focus lock
    const prefixMatch = msg.text.trim().match(/^@?#(\d+)\b\s*([\s\S]*)$/);
    if (prefixMatch?.[1]) {
      const shortId = Number.parseInt(prefixMatch[1], 10);
      const target = this.sessionsDao.getByShortId(shortId);
      if (target) {
        return this.formatResult(
          target,
          'P3_EXPLICIT_OR_FOCUS',
          (prefixMatch[2] ?? '').trim() || msg.text,
        );
      }
    }

    const focusedSessionId = this.focusBySpace.get(msg.spaceId);
    if (focusedSessionId) {
      const focused = this.sessionsDao.getById(focusedSessionId);
      if (focused && focused.status !== 'ARCHIVED') {
        return this.formatResult(focused, 'P3_EXPLICIT_OR_FOCUS', msg.text);
      }
    }

    // P4: Fallback to chat:main (never accidentally hijacks active background tasks)
    return {
      sessionId: 'chat:main',
      priority: 'P4_MAIN_FALLBACK',
      cleanedText: msg.text,
    };
  }

  private formatResult(
    row: SessionRow,
    priority: RouteResult['priority'],
    cleanedText: string,
  ): RouteResult {
    return {
      sessionId: row.session_id,
      priority,
      cleanedText,
      ...(row.status === 'ARCHIVED' ? { archivedWarning: true } : {}),
    };
  }
}
