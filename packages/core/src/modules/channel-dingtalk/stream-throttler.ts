import crypto from 'node:crypto';
import { HubError } from '@powerstation/shared';
import type { DingTalkOpenApiClient } from './openapi-client.js';

export const MAX_DINGTALK_CARD_BYTES = 2867; // 2.8KB

/**
 * 截断超长卡片正文（FR-DT-02）：单卡严格 <= 2.8KB，返回是否触发截断供外层上传 .md 附件。
 */
export function truncateCardMarkdown(
  markdown: string,
  maxBytes = MAX_DINGTALK_CARD_BYTES,
): { content: string; truncated: boolean; originalBytes: number } {
  const originalBytes = Buffer.byteLength(markdown, 'utf8');
  if (originalBytes <= maxBytes) {
    return { content: markdown, truncated: false, originalBytes };
  }
  const suffix = '\n\n> 📎 内容较长已自动截断，完整报告已作为 `.md` 文件附件发送。';
  const budget = Math.max(64, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let end = markdown.length;
  while (end > 0 && Buffer.byteLength(markdown.slice(0, end), 'utf8') > budget) {
    end = Math.floor(end * 0.85);
  }
  return {
    content: markdown.slice(0, end) + suffix,
    truncated: true,
    originalBytes,
  };
}

/**
 * 按 outTrackId 维护单卡严格 FIFO 串行发送队列（FR-DT-02）：
 * 彻底杜绝并发乱序，保证 isFinalize: true 完成后再发终态 instances 更新。
 */
export class PerCardSerialQueue {
  private readonly chains = new Map<string, Promise<void>>();

  enqueue<T>(outTrackId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(outTrackId) ?? Promise.resolve();
    const resultPromise = prev.then(task);
    const tail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(outTrackId, tail);
    void tail.finally(() => {
      if (this.chains.get(outTrackId) === tail) {
        this.chains.delete(outTrackId);
      }
    });
    return resultPromise;
  }

  async drain(outTrackId: string): Promise<void> {
    const tail = this.chains.get(outTrackId);
    if (tail) await tail;
  }
}

interface StreamCardSessionState {
  latestContent: string;
  hasPendingContent: boolean;
  contentTimer: NodeJS.Timeout | null;
  windowMs: number;
  consecutiveFailures: number;
  lastTraceSentAtMs: number;
  pendingTraceParams: Record<string, unknown> | null;
  traceTimer: NodeJS.Timeout | null;
  finalized: boolean;
}

/**
 * 400~500ms Latest-Wins 流式合帧 + 1.5s 轨迹合并 + 严格终态顺序（isFinalize -> instances）
 */
export class CardStreamThrottler {
  private readonly client: DingTalkOpenApiClient;
  private readonly queue: PerCardSerialQueue;
  private readonly defaultWindowMs: number;
  private readonly traceThrottleMs: number;
  private readonly states = new Map<string, StreamCardSessionState>();
  private readonly onDegrade?: (outTrackId: string, err: unknown) => void;

  constructor(params: {
    client: DingTalkOpenApiClient;
    queue?: PerCardSerialQueue;
    windowMs?: number;
    traceThrottleMs?: number;
    onDegrade?: (outTrackId: string, err: unknown) => void;
  }) {
    this.client = params.client;
    this.queue = params.queue ?? new PerCardSerialQueue();
    this.defaultWindowMs = params.windowMs ?? 450;
    this.traceThrottleMs = params.traceThrottleMs ?? 1500;
    if (params.onDegrade) this.onDegrade = params.onDegrade;
  }

  private getState(outTrackId: string): StreamCardSessionState {
    let state = this.states.get(outTrackId);
    if (!state) {
      state = {
        latestContent: '',
        hasPendingContent: false,
        contentTimer: null,
        windowMs: this.defaultWindowMs,
        consecutiveFailures: 0,
        lastTraceSentAtMs: 0,
        pendingTraceParams: null,
        traceTimer: null,
        finalized: false,
      };
      this.states.set(outTrackId, state);
    }
    return state;
  }

  /** 推入最新全量正文，按 450ms Latest-Wins 合并推送 */
  pushContent(outTrackId: string, fullMarkdown: string): void {
    const state = this.getState(outTrackId);
    if (state.finalized) return;

    state.latestContent = fullMarkdown;
    state.hasPendingContent = true;

    if (!state.contentTimer) {
      state.contentTimer = setTimeout(() => {
        state.contentTimer = null;
        if (!state.hasPendingContent || state.finalized) return;
        const snapshot = state.latestContent;
        state.hasPendingContent = false;
        void this.sendStreamFrame(outTrackId, snapshot, false, false);
      }, state.windowMs);
    }
  }

  /** 推入非流式轨迹更新，1.5s 节流合并（或 forceNow 立即推送） */
  pushTrace(outTrackId: string, traceParams: Record<string, unknown>, forceNow = false): void {
    const state = this.getState(outTrackId);
    if (state.finalized) return;

    state.pendingTraceParams = traceParams;
    const elapsed = Date.now() - state.lastTraceSentAtMs;
    if (forceNow || elapsed >= this.traceThrottleMs) {
      if (state.traceTimer) {
        clearTimeout(state.traceTimer);
        state.traceTimer = null;
      }
      const payload = state.pendingTraceParams;
      state.pendingTraceParams = null;
      state.lastTraceSentAtMs = Date.now();
      void this.queue.enqueue(outTrackId, () =>
        this.client.updateCardInstance({ outTrackId, cardParamMap: payload }),
      );
      return;
    }

    if (!state.traceTimer) {
      state.traceTimer = setTimeout(() => {
        state.traceTimer = null;
        if (!state.pendingTraceParams || state.finalized) return;
        const payload = state.pendingTraceParams;
        state.pendingTraceParams = null;
        state.lastTraceSentAtMs = Date.now();
        void this.queue.enqueue(outTrackId, () =>
          this.client.updateCardInstance({ outTrackId, cardParamMap: payload }),
        );
      }, this.traceThrottleMs - elapsed);
    }
  }

  /**
   * 严格终态顺序（FR-DT-02）：
   * 1. 取消未发定时器
   * 2. 经单卡串行队列先完成 PUT /v1.0/card/streaming (isFinalize: true)
   * 3. 等待 ACK 成功后，再发终态 PUT /v1.0/card/instances (trace_expanded: "false")
   */
  async finalize(params: {
    outTrackId: string;
    finalContent: string;
    finalInstanceParams: Record<string, unknown>;
    isError?: boolean;
  }): Promise<{ truncated: boolean }> {
    const state = this.getState(params.outTrackId);
    state.finalized = true;
    if (state.contentTimer) {
      clearTimeout(state.contentTimer);
      state.contentTimer = null;
    }
    if (state.traceTimer) {
      clearTimeout(state.traceTimer);
      state.traceTimer = null;
    }
    state.hasPendingContent = false;
    state.pendingTraceParams = null;

    const { content, truncated } = truncateCardMarkdown(params.finalContent);

    await this.queue.enqueue(params.outTrackId, async () => {
      await this.client.streamCardUpdate({
        outTrackId: params.outTrackId,
        guid: crypto.randomUUID(),
        key: 'content',
        content,
        isFull: true,
        isFinalize: true,
        isError: params.isError ?? false,
      });
    });

    await this.queue.enqueue(params.outTrackId, async () => {
      await this.client.updateCardInstance({
        outTrackId: params.outTrackId,
        cardParamMap: {
          ...params.finalInstanceParams,
          has_artifact: truncated ? 'true' : String(params.finalInstanceParams['has_artifact'] ?? 'false'),
          trace_expanded: 'false',
          is_running: 'false',
        },
      });
    });

    this.states.delete(params.outTrackId);
    return { truncated };
  }

  private async sendStreamFrame(
    outTrackId: string,
    fullMarkdown: string,
    isFinalize: boolean,
    isError: boolean,
  ): Promise<void> {
    const state = this.states.get(outTrackId);
    if (!state) return;

    const { content } = truncateCardMarkdown(fullMarkdown);
    await this.queue.enqueue(outTrackId, async () => {
      try {
        await this.client.streamCardUpdate({
          outTrackId,
          guid: crypto.randomUUID(),
          key: 'content',
          content,
          isFull: true,
          isFinalize,
          isError,
        });
        state.consecutiveFailures = 0;
      } catch (err) {
        state.consecutiveFailures += 1;
        if (err instanceof HubError && err.code === 'DT_CARD_RATE_LIMITED') {
          state.windowMs = 1000;
        }
        if (state.consecutiveFailures >= 3) {
          this.onDegrade?.(outTrackId, err);
        }
      }
    });
  }
}
