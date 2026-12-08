import path from 'node:path';
import chokidar, { type FSWatcher } from 'chokidar';

export interface ConfigChangeEvent {
  filePath: string;
  eventType: 'add' | 'change' | 'unlink';
  source: 'external_fs';
  tsMs: number;
}

export type ConfigChangeListener = (event: ConfigChangeEvent) => void;

/**
 * FS-003 双向热重载文件监听器：
 * - chokidar 监听 ~/.agent-hub 受控配置文件（忽略 **\/.git\/** 与 *.tmp.*）
 * - 500ms 防抖
 * - 支持 admin_ui 主动写盘时的短时抑制，避免双次重载
 */
export class ConfigWatcher {
  private readonly watchPaths: string[];
  private readonly debounceMs: number;
  private watcher: FSWatcher | null = null;
  private readonly listeners = new Set<ConfigChangeListener>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly suppressedUntil = new Map<string, number>();

  constructor(watchPaths: string[], debounceMs = 500) {
    this.watchPaths = watchPaths;
    this.debounceMs = debounceMs;
  }

  onChange(listener: ConfigChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Admin API 主动写盘前调用，短时抑制同一路径的 external_fs 事件 */
  suppressNext(filePath: string, durationMs = 1500): void {
    this.suppressedUntil.set(path.resolve(filePath), Date.now() + durationMs);
  }

  start(): void {
    if (this.watcher) return;
    this.watcher = chokidar.watch(this.watchPaths, {
      ignoreInitial: true,
      ignored: [/(^|[/\\])\.git([/\\]|$)/, /\.tmp\.\d+\.[a-f0-9]+$/],
      persistent: true,
    });

    const schedule = (eventType: 'add' | 'change' | 'unlink') => (rawPath: string) => {
      const resolved = path.resolve(rawPath);
      const suppressExpiry = this.suppressedUntil.get(resolved);
      if (suppressExpiry !== undefined) {
        if (Date.now() <= suppressExpiry) return;
        this.suppressedUntil.delete(resolved);
      }

      const prevTimer = this.timers.get(resolved);
      if (prevTimer) clearTimeout(prevTimer);

      const timer = setTimeout(() => {
        this.timers.delete(resolved);
        const event: ConfigChangeEvent = {
          filePath: resolved,
          eventType,
          source: 'external_fs',
          tsMs: Date.now(),
        };
        for (const listener of this.listeners) {
          try {
            listener(event);
          } catch {
            // isolate listener error
          }
        }
      }, this.debounceMs);

      this.timers.set(resolved, timer);
    };

    this.watcher.on('add', schedule('add'));
    this.watcher.on('change', schedule('change'));
    this.watcher.on('unlink', schedule('unlink'));
  }

  async stop(): Promise<void> {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
    }
  }
}
