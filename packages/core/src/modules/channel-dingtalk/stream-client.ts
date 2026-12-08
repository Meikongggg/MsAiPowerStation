import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream';
import type { DingTalkCardCallbackEvent } from '@powerstation/shared';

export interface StreamRobotMessagePayload {
  msgId: string;
  conversationId: string;
  conversationType: '1' | '2'; // 1=DM, 2=Group
  senderStaffId: string;
  text?: { content?: string };
  content?: {
    recognition?: string;
    downloadCode?: string;
    fileName?: string;
  };
  msgtype: string;
  repliedMsg?: { msgId?: string };
  createAt?: number;
}

export interface StreamClientCallbacks {
  onRobotMessage: (msg: StreamRobotMessagePayload) => Promise<void>;
  onCardCallback: (ev: DingTalkCardCallbackEvent) => Promise<void>;
  onStatusChange?: (status: 'CONNECTED' | 'RECONNECTING' | 'DISCONNECTED') => void;
}

const TOPIC_CARD_CALLBACK = '/v1.0/card/instances/callback';

/**
 * FR-DT-01 钉钉 Stream 长连接封装：
 * - 独立 Watchdog、onclose 显式清理旧 Timer、指数退避 + Jitter 重连
 * - 入站 msgId 内存滑窗幂等去重（防 Stream 重推触发重复任务）
 */
export class DingTalkStreamClient {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly callbacks: StreamClientCallbacks;
  private client: DWClient | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private stopped = true;
  private attempt = 0;
  private status: 'CONNECTED' | 'RECONNECTING' | 'DISCONNECTED' = 'DISCONNECTED';
  private readonly seenMsgIds = new Set<string>();

  constructor(params: {
    clientId: string;
    clientSecret: string;
    callbacks: StreamClientCallbacks;
  }) {
    this.clientId = params.clientId;
    this.clientSecret = params.clientSecret;
    this.callbacks = params.callbacks;
  }

  getStatus(): 'CONNECTED' | 'RECONNECTING' | 'DISCONNECTED' {
    return this.status;
  }

  /** 供单测或入站去重使用：若已见过返回 false，否则登记并返回 true */
  markMessageOnce(dedupId: string): boolean {
    if (this.seenMsgIds.has(dedupId)) return false;
    this.seenMsgIds.add(dedupId);
    if (this.seenMsgIds.size > 5000) {
      const oldest = this.seenMsgIds.values().next().value;
      if (oldest !== undefined) this.seenMsgIds.delete(oldest);
    }
    return true;
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    if (this.client) {
      try {
        this.client.disconnect();
      } catch {
        // ignore disconnect error
      }
      this.client = null;
    }
    this.setStatus('DISCONNECTED');
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.clearTimers();

    const dw = new DWClient({
      clientId: this.clientId,
      clientSecret: this.clientSecret,
      debug: false,
      keepAlive: true,
    });

    dw.registerCallbackListener(TOPIC_ROBOT, async (res) => {
      try {
        dw.socketCallBackResponse(res.headers.messageId, { status: 'SUCCESS' });
        const payload = JSON.parse(res.data) as StreamRobotMessagePayload;
        if (!this.markMessageOnce(`msg:${payload.msgId}`)) return;
        await this.callbacks.onRobotMessage(payload);
      } catch {
        // swallow so stream loop survives
      }
    });

    dw.registerCallbackListener(TOPIC_CARD_CALLBACK, async (res) => {
      try {
        dw.socketCallBackResponse(res.headers.messageId, { status: 'SUCCESS' });
        const ev = JSON.parse(res.data) as DingTalkCardCallbackEvent;
        if (!this.markMessageOnce(`card:${res.headers.messageId}`)) return;
        await this.callbacks.onCardCallback(ev);
      } catch {
        // swallow
      }
    });

    this.client = dw;
    try {
      await dw.connect();
      this.attempt = 0;
      this.setStatus('CONNECTED');
      this.startWatchdog();
    } catch {
      this.scheduleReconnect();
    }
  }

  private startWatchdog(): void {
    this.watchdogTimer = setInterval(() => {
      if (this.stopped || !this.client) return;
      if (!this.client.connected) {
        this.scheduleReconnect();
      }
    }, 30_000);
    this.watchdogTimer.unref?.();
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    this.clearTimers();
    if (this.client) {
      try {
        this.client.disconnect();
      } catch {
        // ignore
      }
      this.client = null;
    }
    this.setStatus('RECONNECTING');
    this.attempt += 1;
    const baseMs = Math.min(30_000, 1000 * 2 ** Math.min(this.attempt, 5));
    const jitter = Math.floor(Math.random() * 500);
    this.reconnectTimer = setTimeout(() => {
      void this.connect();
    }, baseMs + jitter);
    this.reconnectTimer.unref?.();
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private setStatus(next: 'CONNECTED' | 'RECONNECTING' | 'DISCONNECTED'): void {
    this.status = next;
    this.callbacks.onStatusChange?.(next);
  }
}
