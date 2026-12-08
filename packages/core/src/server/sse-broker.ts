import type {
  AdminSseEnvelope,
  AdminSseEvent,
  AdminSseTopic,
} from '@powerstation/shared';
import type { TypedEventBus } from '../kernel/event-bus.js';

export type SseSink = (envelope: AdminSseEnvelope<AdminSseEvent>) => void;

const RING_BUFFER_CAPACITY = 500;

/**
 * FR-UI-03 SSE 事件中心：
 * - 500 条内存环形缓冲支持 Last-Event-ID 断线续传
 * - 超出缓冲窗口时自动下发 system.resync_required
 */
export class SseBroker {
  private seq = 0;
  private readonly ringBuffer: Array<AdminSseEnvelope<AdminSseEvent>> = [];
  private readonly subscribers = new Map<SseSink, ReadonlySet<AdminSseTopic> | null>();
  private readonly unsubs: Array<() => void> = [];

  attachEventBus(eventBus: TypedEventBus): void {
    this.unsubs.push(
      eventBus.on('approval.updated', (ev) => {
        this.publish('approvals', { type: 'approval.updated', payload: ev });
      }),
      eventBus.on('config.reloaded', (ev) => {
        this.publish('config', {
          type: 'config.reloaded',
          payload: {
            domain: ev.domain,
            filePath: ev.filePath,
            etag: ev.etag,
            source: ev.source === 'rollback' ? 'admin_ui' : ev.source,
            valid: ev.valid,
            ...(ev.error !== undefined ? { error: ev.error } : {}),
          },
        });
      }),
      eventBus.on('system.killswitch', (ev) => {
        this.publish('system', { type: 'system.killswitch', payload: ev });
      }),
      eventBus.on('agent.event', (ev) => {
        if (
          ev.kind === 'thought' ||
          ev.kind === 'text_delta' ||
          ev.kind === 'tool_start' ||
          ev.kind === 'tool_result' ||
          ev.kind === 'handoff' ||
          ev.kind === 'escalation' ||
          ev.kind === 'fallback' ||
          ev.kind === 'artifact_offloaded' ||
          ev.kind === 'final'
        ) {
          this.publish('tasks', {
            type: 'task.trace',
            payload: {
              sessionId: ev.sessionId,
              runId: ev.runId,
              stepIndex: 'stepIndex' in ev ? ev.stepIndex : 0,
              kind: ev.kind,
              summary:
                ev.kind === 'text_delta'
                  ? ev.delta
                  : ev.kind === 'final'
                    ? ev.finalMarkdown
                    : 'summary' in ev
                      ? ev.summary
                      : ev.kind,
            },
          });
        }
      }),
    );
  }

  publish(topic: AdminSseTopic, event: AdminSseEvent): AdminSseEnvelope<AdminSseEvent> {
    this.seq += 1;
    const envelope: AdminSseEnvelope<AdminSseEvent> = {
      id: String(this.seq),
      tsMs: Date.now(),
      topic,
      type: event.type,
      payload: event.payload,
    } as AdminSseEnvelope<AdminSseEvent>;

    this.ringBuffer.push(envelope);
    if (this.ringBuffer.length > RING_BUFFER_CAPACITY) {
      this.ringBuffer.shift();
    }

    for (const [sink, topics] of this.subscribers.entries()) {
      if (!topics || topics.has(topic)) {
        try {
          sink(envelope);
        } catch {
          // isolate broken client
        }
      }
    }

    return envelope;
  }

  subscribe(
    sink: SseSink,
    options?: { topics?: AdminSseTopic[]; lastEventId?: string | undefined },
  ): () => void {
    const topicSet =
      options?.topics && options.topics.length > 0 ? new Set<AdminSseTopic>(options.topics) : null;

    if (options?.lastEventId) {
      const requested = Number.parseInt(options.lastEventId, 10);
      const oldest = this.ringBuffer[0] ? Number.parseInt(this.ringBuffer[0].id, 10) : this.seq + 1;
      if (Number.isFinite(requested) && requested < oldest - 1) {
        sink({
          id: String(this.seq),
          tsMs: Date.now(),
          topic: 'system',
          type: 'system.resync_required',
          payload: { reason: 'Last-Event-ID older than 500-frame ring buffer' },
        });
      } else if (Number.isFinite(requested)) {
        for (const item of this.ringBuffer) {
          if (Number.parseInt(item.id, 10) > requested && (!topicSet || topicSet.has(item.topic))) {
            sink(item);
          }
        }
      }
    }

    this.subscribers.set(sink, topicSet);
    return () => {
      this.subscribers.delete(sink);
    };
  }

  dispose(): void {
    for (const u of this.unsubs) u();
    this.unsubs.length = 0;
    this.subscribers.clear();
  }
}
