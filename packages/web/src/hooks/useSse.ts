import { useEffect, useRef, useState } from 'react';
import type { AdminSseEnvelope, AdminSseEvent, AdminSseTopic } from '@powerstation/shared';

export interface UseSseOptions {
  topics?: AdminSseTopic[];
  enabled?: boolean;
  onEvent?: (envelope: AdminSseEnvelope<AdminSseEvent>) => void;
  onResyncRequired?: (reason: string) => void;
}

/**
 * 自动重连 SSE Hook（FR-UI-03）：
 * - 订阅 /api/admin/v1/events/stream
 * - 浏览器原生维护 Last-Event-ID 断点续传；收到 system.resync_required 时触发全量快照刷新
 */
export function useSse(options: UseSseOptions = {}) {
  const { topics, enabled = true, onEvent, onResyncRequired } = options;
  const [connected, setConnected] = useState(false);
  const [lastEventId, setLastEventId] = useState<string | null>(null);
  const onEventRef = useRef(onEvent);
  const onResyncRef = useRef(onResyncRequired);
  onEventRef.current = onEvent;
  onResyncRef.current = onResyncRequired;

  const topicsQuery = topics && topics.length > 0 ? `?topics=${topics.join(',')}` : '';

  useEffect(() => {
    if (!enabled || typeof EventSource === 'undefined') return;
    const url = `/api/admin/v1/events/stream${topicsQuery}`;
    const es = new EventSource(url, { withCredentials: true });

    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.onmessage = (ev) => {
      try {
        const envelope = JSON.parse(ev.data) as AdminSseEnvelope<AdminSseEvent>;
        if (envelope.id) setLastEventId(envelope.id);
        if (envelope.type === 'system.resync_required') {
          onResyncRef.current?.(envelope.payload.reason);
        }
        onEventRef.current?.(envelope);
      } catch {
        // ignore malformed keepalive or frame
      }
    };

    return () => {
      es.close();
      setConnected(false);
    };
  }, [enabled, topicsQuery]);

  return { connected, lastEventId };
}
