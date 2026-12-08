import type { TypedEventBus } from './event-bus.js';

export type WakeRecoveryHook = (sleptMs: number) => Promise<void> | void;

/**
 * MOD-001 / FR-RES-02 休眠唤醒与离线生存模式监测器：
 * - 通过定时器时间漂移探测 Mac 休眠唤醒，触发已注册的自愈钩子与 system.wake 事件
 * - 维护 offlineModeActive 状态供 Web 指挥中心与路由层使用
 */
export class PowerMonitor {
  private readonly eventBus: TypedEventBus;
  private readonly wakeHooks = new Set<WakeRecoveryHook>();
  private timer: NodeJS.Timeout | null = null;
  private lastTickMs = Date.now();
  private offlineMode = false;

  constructor(eventBus: TypedEventBus) {
    this.eventBus = eventBus;
  }

  isOffline(): boolean {
    return this.offlineMode;
  }

  async setOffline(offline: boolean): Promise<void> {
    if (this.offlineMode === offline) return;
    this.offlineMode = offline;
    await this.eventBus.emit('system.offline', { offline, tsMs: Date.now() });
  }

  onWake(hook: WakeRecoveryHook): () => void {
    this.wakeHooks.add(hook);
    return () => {
      this.wakeHooks.delete(hook);
    };
  }

  start(pollIntervalMs = 5000, sleepThresholdMs = 20_000): void {
    if (this.timer) return;
    this.lastTickMs = Date.now();
    this.timer = setInterval(() => {
      const now = Date.now();
      const delta = now - this.lastTickMs;
      this.lastTickMs = now;
      if (delta > pollIntervalMs + sleepThresholdMs) {
        void this.triggerWake(delta);
      }
    }, pollIntervalMs);
    this.timer.unref?.();
  }

  async triggerWake(sleptMs: number): Promise<void> {
    await this.eventBus.emit('system.wake', { sleptMs, tsMs: Date.now() });
    for (const hook of this.wakeHooks) {
      try {
        await hook(sleptMs);
      } catch {
        // isolate hook error
      }
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
