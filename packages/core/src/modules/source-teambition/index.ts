import {
  type EdgeWebhookEnvelope,
  type EventSourceAdapter,
  type ModuleRuntimeStatus,
  type PowerModule,
  type PowerModuleManifest,
} from '@powerstation/shared';
import type { KernelContext } from '../../kernel/power-kernel.js';
import { SystemKvDao } from '../../db/index.js';
import { TeambitionAntiLoopGuard } from './anti-loop.js';
import { TeambitionDebouncer } from './debouncer.js';
import { TeambitionDictionaryCache } from './dictionary-cache.js';

export const SOURCE_TEAMBITION_MANIFEST: PowerModuleManifest = {
  id: 'source-teambition',
  name: 'Teambition Event Source',
  version: '0.1.0',
  kind: 'event_source',
  dependencies: [],
  reloadMode: 'hot_swap',
  uiMeta: [
    {
      path: 'teambition.app_secret',
      label: 'Teambition OpenAPI App Secret（模式 A 可选）',
      description: '无管理员权限时可留空，自动使用模式 B（钉钉转发半自动闭环）',
      widget: 'secret-keychain',
      keychainAccount: 'teambition.app_secret',
      group: 'teambition',
      order: 10,
      reloadMode: 'hot_swap',
      monotonicTighten: 'none',
    },
  ],
};

export class SourceTeambitionModule implements PowerModule<KernelContext>, EventSourceAdapter {
  public readonly manifest = SOURCE_TEAMBITION_MANIFEST;
  public readonly sourceId = 'teambition';

  private ctx: KernelContext | null = null;
  private debouncer: TeambitionDebouncer | null = null;
  private dictCache: TeambitionDictionaryCache | null = null;
  private readonly antiLoop = new TeambitionAntiLoopGuard();

  async init(ctx: KernelContext): Promise<void> {
    this.ctx = ctx;
    this.debouncer = new TeambitionDebouncer({ kvDao: new SystemKvDao(ctx.db) });
    this.dictCache = new TeambitionDictionaryCache(ctx.db);
  }

  async start(): Promise<void> {
    this.ctx?.registry.registerEventSource(this);
  }

  async stop(_reason: string): Promise<void> {
    this.ctx?.registry.unregisterEventSource(this.sourceId);
  }

  async healthCheck(): Promise<ModuleRuntimeStatus> {
    return {
      moduleId: this.manifest.id,
      enabled: true,
      lifecycleState: 'RUNNING',
      health: 'HEALTHY',
      summary: `Teambition source ready (pending buckets: ${this.debouncer?.getPendingCount() ?? 0})`,
      lastCheckedAtMs: Date.now(),
    };
  }

  getAntiLoopGuard(): TeambitionAntiLoopGuard {
    return this.antiLoop;
  }

  getDebouncer(): TeambitionDebouncer | null {
    return this.debouncer;
  }

  getDictionaryCache(): TeambitionDictionaryCache | null {
    return this.dictCache;
  }

  async verifySignature(envelope: EdgeWebhookEnvelope): Promise<boolean> {
    return envelope.pathTokenVerified;
  }

  async prefilterAndEnrich(
    envelope: EdgeWebhookEnvelope,
  ): Promise<{ drop: boolean; dropReason?: string; enrichedPayload?: unknown }> {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(envelope.rawBody) as Record<string, unknown>;
    } catch {
      return { drop: true, dropReason: 'TEAMBITION_INVALID_JSON' };
    }

    const taskId = String(payload['taskId'] ?? payload['_taskId'] ?? 'unknown');
    const comment = typeof payload['comment'] === 'string' ? payload['comment'] : '';
    if (comment && this.antiLoop.isSelfEcho(taskId, comment)) {
      return { drop: true, dropReason: 'TEAMBITION_SELF_ECHO_BLOCKED' };
    }

    return { drop: false, enrichedPayload: payload };
  }
}

export { TeambitionAntiLoopGuard, AGENT_HUB_SIGNATURE_SUFFIX } from './anti-loop.js';
export { TeambitionDebouncer } from './debouncer.js';
export { TeambitionDictionaryCache } from './dictionary-cache.js';
