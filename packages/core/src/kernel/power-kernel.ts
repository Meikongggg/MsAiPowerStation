import YAML from 'yaml';
import {
  HubError,
  type ModuleLifecycleState,
  type ModuleRuntimeStatus,
  type PowerModule,
} from '@powerstation/shared';
import {
  ApprovalsDao,
  AuditLogDao,
  CliQuotaDao,
  LedgerDao,
  OutboxDao,
  RawEventsDao,
  SessionsDao,
  SystemKvDao,
  type SqliteDb,
  type TaskRunRow,
} from '../db/index.js';
import type { KeychainStore } from '../storage/keychain.js';
import type { HubLogger } from '../storage/logger.js';
import type { HubPaths } from '../storage/paths.js';
import { ConfigBus } from './config-bus.js';
import { TypedEventBus } from './event-bus.js';
import { FlightRecorder } from './flight-recorder.js';
import { ModuleRegistry } from './module-registry.js';
import { PowerMonitor } from './power-monitor.js';
import { topoSortModules } from './topo-sort.js';

export interface KernelContext {
  readonly paths: HubPaths;
  readonly db: SqliteDb;
  readonly daos: {
    systemKv: SystemKvDao;
    outbox: OutboxDao;
    sessions: SessionsDao;
    approvals: ApprovalsDao;
    rawEvents: RawEventsDao;
    ledger: LedgerDao;
    auditLog: AuditLogDao;
    cliQuota: CliQuotaDao;
  };
  readonly eventBus: TypedEventBus;
  readonly registry: ModuleRegistry;
  readonly configBus: ConfigBus;
  readonly keychain: KeychainStore;
  readonly logger: HubLogger;
  readonly powerMonitor: PowerMonitor;
  readonly flightRecorder: FlightRecorder;
}

interface ModuleRecord {
  module: PowerModule<KernelContext>;
  state: ModuleLifecycleState;
  lastError?: string;
  failureTimestamps: number[];
}

const CRASH_WINDOW_MS = 5 * 60 * 1000;
const CRASH_THRESHOLD = 3;
const CIRCUIT_WINDOW_MS = 60 * 1000;
const CIRCUIT_THRESHOLD = 5;
const DRAIN_TIMEOUT_MS = 5000;

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * MOD-001 微内核编排底座 PowerKernel：
 * - DAG 拓扑启停与逆拓扑优雅关机
 * - 单模块平滑热重启 reloadModule(id)（不杀主进程、不中断其他在跑任务）
 * - 5 分钟 3 次崩溃自动切 Safe Mode + 单模块 60s/5次 熔断
 * - 启动 INTERRUPTED 断点扫描器与全局急停状态持久化
 */
export class PowerKernel {
  public readonly ctx: KernelContext;
  private readonly modules = new Map<string, ModuleRecord>();
  private bootOrder: string[] = [];
  private safeModeActive = false;
  private interruptedRunsOnBoot: TaskRunRow[] = [];

  constructor(params: {
    paths: HubPaths;
    db: SqliteDb;
    keychain: KeychainStore;
    logger: HubLogger;
  }) {
    const eventBus = new TypedEventBus(params.logger);
    const registry = new ModuleRegistry();
    const configBus = new ConfigBus({
      paths: params.paths,
      eventBus,
      extraSecretProvider: () => params.keychain.getLoadedSecretValues(),
    });
    const powerMonitor = new PowerMonitor(eventBus);
    const flightRecorder = new FlightRecorder(params.paths.runsDir);

    this.ctx = {
      paths: params.paths,
      db: params.db,
      daos: {
        systemKv: new SystemKvDao(params.db),
        outbox: new OutboxDao(params.db),
        sessions: new SessionsDao(params.db),
        approvals: new ApprovalsDao(params.db),
        rawEvents: new RawEventsDao(params.db),
        ledger: new LedgerDao(params.db),
        auditLog: new AuditLogDao(params.db),
        cliQuota: new CliQuotaDao(params.db),
      },
      eventBus,
      registry,
      configBus,
      keychain: params.keychain,
      logger: params.logger,
      powerMonitor,
      flightRecorder,
    };
  }

  isSafeMode(): boolean {
    return this.safeModeActive;
  }

  getInterruptedRunsOnBoot(): readonly TaskRunRow[] {
    return this.interruptedRunsOnBoot;
  }

  isKillSwitchActive(): boolean {
    return this.ctx.daos.systemKv.getJson<boolean>('system_halted') === true;
  }

  registerModule(mod: PowerModule<KernelContext>): void {
    const id = mod.manifest.id;
    if (this.modules.has(id)) {
      throw new HubError('MOD_DUPLICATE_ID', `Module "${id}" is already registered.`, 409);
    }
    this.modules.set(id, {
      module: mod,
      state: 'REGISTERED',
      failureTimestamps: [],
    });
  }

  getRegisteredModules(): Array<{ manifest: PowerModule<KernelContext>['manifest']; state: ModuleLifecycleState; lastError?: string }> {
    return Array.from(this.modules.values()).map((r) => ({
      manifest: r.module.manifest,
      state: r.state,
      ...(r.lastError !== undefined ? { lastError: r.lastError } : {}),
    }));
  }

  async boot(options: { nowMs?: number; skipCrashCheck?: boolean } = {}): Promise<{
    safeMode: boolean;
    startedModules: string[];
    interruptedRuns: TaskRunRow[];
  }> {
    const now = options.nowMs ?? Date.now();

    // 1. 扫描上次异常退出的遗留 RUNNING 任务 -> INTERRUPTED（绝不盲目自动重跑）
    this.interruptedRunsOnBoot = this.ctx.daos.sessions.markStaleRunningAsInterrupted(
      process.pid,
      now,
    );

    // 2. 5 分钟内连续 3 次非正常退出自动进入 Safe Mode（FR-RES-01）
    if (!options.skipCrashCheck) {
      const unclean = this.ctx.daos.systemKv.getJson<boolean>('unclean_exit_marker') === true;
      const history = (this.ctx.daos.systemKv.getJson<number[]>('crash_timestamps_ms') ?? []).filter(
        (ts) => now - ts <= CRASH_WINDOW_MS,
      );
      if (unclean) {
        history.push(now);
        this.ctx.daos.systemKv.setJson('crash_timestamps_ms', history, now);
      }
      this.ctx.daos.systemKv.setJson('unclean_exit_marker', true, now);

      if (history.length >= CRASH_THRESHOLD) {
        this.safeModeActive = true;
        this.ctx.logger.error('kernel', 'Crash loop detected (>=3 unclean exits in 5m). Entering SAFE_MODE.');
        for (const rec of this.modules.values()) {
          rec.state = 'SAFE_MODE';
        }
        return {
          safeMode: true,
          startedModules: [],
          interruptedRuns: this.interruptedRunsOnBoot,
        };
      }
    }

    // 3. 读取 hub.yaml 启用清单并执行 DAG 拓扑排序
    const hubConfig = this.ctx.configBus.getHubConfig();
    const enabledNodes = Array.from(this.modules.values())
      .filter((rec) => {
        const entry = hubConfig.modules[rec.module.manifest.id];
        return entry ? entry.enabled : true;
      })
      .map((rec) => ({
        id: rec.module.manifest.id,
        dependencies: rec.module.manifest.dependencies,
      }));

    this.bootOrder = topoSortModules(enabledNodes);

    const started: string[] = [];
    for (const id of this.bootOrder) {
      const rec = this.modules.get(id)!;
      try {
        await this.setModuleState(id, 'INITIALIZING');
        await rec.module.init(this.ctx);
        await this.setModuleState(id, 'READY');
        await rec.module.start();
        await this.setModuleState(id, 'RUNNING');
        started.push(id);
      } catch (err) {
        rec.lastError = err instanceof Error ? err.message : String(err);
        await this.setModuleState(id, 'FAILED', rec.lastError);
        this.ctx.logger.error('kernel', `Module "${id}" failed to start; isolated`, {
          moduleId: id,
          error: rec.lastError,
        });
      }
    }

    this.ctx.powerMonitor.start();
    return {
      safeMode: false,
      startedModules: started,
      interruptedRuns: this.interruptedRunsOnBoot,
    };
  }

  /** 单模块平滑热重启（MOD-001 / FR-MOD-01）：绝不重启主进程、不中断其他在跑任务 */
  async reloadModule(moduleId: string, reason = 'config_reload'): Promise<void> {
    const rec = this.modules.get(moduleId);
    if (!rec) {
      throw new HubError('CFG_VALIDATION_FAILED', `Module "${moduleId}" is not registered.`, 404);
    }

    await this.setModuleState(moduleId, 'RELOADING', reason);
    try {
      await withTimeout(rec.module.stop(reason), DRAIN_TIMEOUT_MS, `stop(${moduleId})`);
      await rec.module.init(this.ctx);
      await rec.module.start();
      delete rec.lastError;
      await this.setModuleState(moduleId, 'RUNNING');
    } catch (err) {
      rec.lastError = err instanceof Error ? err.message : String(err);
      await this.setModuleState(moduleId, 'FAILED', rec.lastError);
      throw err;
    }
  }

  /** 动态启停单模块并原子写回 hub.yaml + Git 快照 */
  async toggleModule(moduleId: string, enabled: boolean): Promise<void> {
    const rec = this.modules.get(moduleId);
    if (!rec) {
      throw new HubError('CFG_VALIDATION_FAILED', `Module "${moduleId}" is not registered.`, 404);
    }

    if (!enabled) {
      // Check if any currently RUNNING module depends on this module
      for (const other of this.modules.values()) {
        if (
          other.state === 'RUNNING' &&
          other.module.manifest.dependencies.includes(moduleId)
        ) {
          throw new HubError(
            'CFG_VALIDATION_FAILED',
            `Cannot disable "${moduleId}": active module "${other.module.manifest.id}" depends on it.`,
            422,
          );
        }
      }
    }

    const { parsed, etag } = this.ctx.configBus.readRaw('hub');
    const hubCfg = parsed as ReturnType<ConfigBus['getHubConfig']>;
    hubCfg.modules[moduleId] = {
      ...(hubCfg.modules[moduleId] ?? {}),
      enabled,
    };
    await this.ctx.configBus.writeRaw({
      domain: 'hub',
      content: YAML.stringify(hubCfg),
      expectedEtag: etag,
      source: 'admin_ui',
    });

    if (enabled && rec.state !== 'RUNNING') {
      await this.setModuleState(moduleId, 'INITIALIZING');
      await rec.module.init(this.ctx);
      await rec.module.start();
      await this.setModuleState(moduleId, 'RUNNING');
      if (!this.bootOrder.includes(moduleId)) this.bootOrder.push(moduleId);
    } else if (!enabled && rec.state === 'RUNNING') {
      await this.setModuleState(moduleId, 'STOPPING', 'disabled_by_user');
      await withTimeout(rec.module.stop('disabled_by_user'), DRAIN_TIMEOUT_MS, `stop(${moduleId})`);
      await this.setModuleState(moduleId, 'STOPPED', 'disabled_by_user');
    }
  }

  /** 单模块熔断器：60s 内连续异常 >= 5 次自动置 CIRCUIT_OPEN（FR-RES-01） */
  async recordModuleFailure(moduleId: string, errorMessage: string, nowMs = Date.now()): Promise<boolean> {
    const rec = this.modules.get(moduleId);
    if (!rec) return false;
    rec.lastError = errorMessage;
    rec.failureTimestamps = rec.failureTimestamps.filter((ts) => nowMs - ts <= CIRCUIT_WINDOW_MS);
    rec.failureTimestamps.push(nowMs);
    if (rec.failureTimestamps.length >= CIRCUIT_THRESHOLD && rec.state !== 'CIRCUIT_OPEN') {
      await this.setModuleState(moduleId, 'CIRCUIT_OPEN', errorMessage);
      return true;
    }
    return false;
  }

  /** 退出 Safe Mode 清除崩溃计数 */
  clearSafeMode(): void {
    this.safeModeActive = false;
    this.ctx.daos.systemKv.setJson('crash_timestamps_ms', []);
    this.ctx.daos.systemKv.setJson('unclean_exit_marker', false);
  }

  /** 聚合所有模块健康状态（单模块 1,000ms 超时保护） */
  async collectModuleStatuses(): Promise<ModuleRuntimeStatus[]> {
    const hubCfg = this.ctx.configBus.getHubConfig();
    const statuses: ModuleRuntimeStatus[] = [];

    for (const [id, rec] of this.modules.entries()) {
      const enabled = hubCfg.modules[id]?.enabled ?? true;
      if (!enabled || rec.state === 'STOPPED' || rec.state === 'SAFE_MODE') {
        statuses.push({
          moduleId: id,
          enabled,
          lifecycleState: rec.state,
          health: 'DISABLED',
          lastCheckedAtMs: Date.now(),
          ...(rec.lastError !== undefined ? { lastError: rec.lastError } : {}),
        });
        continue;
      }

      if (rec.state === 'FAILED' || rec.state === 'CIRCUIT_OPEN') {
        statuses.push({
          moduleId: id,
          enabled,
          lifecycleState: rec.state,
          health: 'UNHEALTHY',
          lastCheckedAtMs: Date.now(),
          ...(rec.lastError !== undefined ? { lastError: rec.lastError } : {}),
        });
        continue;
      }

      try {
        const res = await withTimeout(rec.module.healthCheck(), 1000, `healthCheck(${id})`);
        statuses.push(res);
      } catch (err) {
        statuses.push({
          moduleId: id,
          enabled,
          lifecycleState: 'DEGRADED',
          health: 'DEGRADED',
          lastCheckedAtMs: Date.now(),
          lastError: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return statuses;
  }

  /** 逆拓扑序优雅停机（MOD-001） */
  async shutdown(reason = 'shutdown'): Promise<void> {
    this.ctx.powerMonitor.stop();
    await this.ctx.configBus.stopWatching();

    const reverseOrder = [...this.bootOrder].reverse();
    for (const id of reverseOrder) {
      const rec = this.modules.get(id);
      if (!rec || rec.state === 'STOPPED' || rec.state === 'REGISTERED') continue;
      try {
        await this.setModuleState(id, 'STOPPING', reason);
        await withTimeout(rec.module.stop(reason), DRAIN_TIMEOUT_MS, `stop(${id})`);
        await this.setModuleState(id, 'STOPPED', reason);
      } catch (err) {
        this.ctx.logger.error('kernel', `Error stopping module "${id}"`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Clear unclean exit marker so clean shutdown never counts toward Safe Mode
    this.ctx.daos.systemKv.setJson('unclean_exit_marker', false);
  }

  private async setModuleState(
    moduleId: string,
    state: ModuleLifecycleState,
    reason?: string,
  ): Promise<void> {
    const rec = this.modules.get(moduleId);
    if (rec) rec.state = state;
    await this.ctx.eventBus.emit('module.lifecycle', {
      moduleId,
      state,
      ...(reason !== undefined ? { reason } : {}),
    });
  }
}
