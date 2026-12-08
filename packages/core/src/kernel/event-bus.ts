import type {
  AgentEvent,
  ApprovalIntent,
  ApprovalStatus,
  ModuleLifecycleState,
  NormalizedEvent,
  RoutingDecision,
} from '@powerstation/shared';
import type { HubLogger } from '../storage/logger.js';

export interface KernelEventMap {
  'agent.event': AgentEvent;
  'approval.requested': ApprovalIntent;
  'approval.updated': {
    approvalId: string;
    sessionId: string;
    runId: string;
    status: ApprovalStatus;
    decidedBy?: 'web_console' | 'dingtalk' | 'feishu' | 'wecom' | 'timeout_watchdog' | 'kill_switch';
    userInstruction?: string;
  };
  'config.reloaded': {
    domain: string;
    filePath: string;
    etag: string;
    source: 'admin_ui' | 'external_fs' | 'rollback';
    valid: boolean;
    error?: string;
  };
  'module.lifecycle': {
    moduleId: string;
    state: ModuleLifecycleState;
    reason?: string;
  };
  'system.killswitch': {
    active: boolean;
    triggeredAtMs: number;
    killedPids: number[];
    cancelledApprovals: number;
  };
  'system.wake': {
    sleptMs: number;
    tsMs: number;
  };
  'system.offline': {
    offline: boolean;
    tsMs: number;
  };
  'webhook.event.routed': {
    event: NormalizedEvent;
    decision: RoutingDecision;
  };
}

export type KernelEventName = keyof KernelEventMap;
export type KernelEventHandler<K extends KernelEventName> = (
  payload: KernelEventMap[K],
) => void | Promise<void>;

/**
 * MOD-001 强类型异步事件总线：
 * - 单订阅者抛错仅记录结构化日志并隔离，绝不拖垮同事件的其他消费者
 */
export class TypedEventBus {
  private readonly handlers = new Map<KernelEventName, Set<KernelEventHandler<KernelEventName>>>();
  private readonly logger: HubLogger | undefined;

  constructor(logger?: HubLogger) {
    this.logger = logger;
  }

  on<K extends KernelEventName>(event: K, handler: KernelEventHandler<K>): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    const wrapped = handler as KernelEventHandler<KernelEventName>;
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
    };
  }

  async emit<K extends KernelEventName>(event: K, payload: KernelEventMap[K]): Promise<void> {
    const set = this.handlers.get(event);
    if (!set || set.size === 0) return;

    const snapshot = Array.from(set);
    await Promise.all(
      snapshot.map(async (fn) => {
        try {
          await fn(payload);
        } catch (err) {
          this.logger?.error('event-bus', `Subscriber failed for event "${event}"`, {
            event,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }),
    );
  }

  listenerCount(event: KernelEventName): number {
    return this.handlers.get(event)?.size ?? 0;
  }
}
