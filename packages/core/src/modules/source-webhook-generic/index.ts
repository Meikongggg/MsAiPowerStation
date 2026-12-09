import {
  type EdgeWebhookEnvelope,
  type EventSourceAdapter,
  type ModuleRuntimeStatus,
  type PowerModule,
  type PowerModuleManifest,
} from '@powerstation/shared';
import type { KernelContext } from '../../kernel/power-kernel.js';
import { RawEventsDao } from '../../db/index.js';
import { WebhookSourceConfigSchema, type WebhookSourceConfig } from '../../webhook/source-loader.js';
import { GenericWebhookPipeline, TokenBucketRateLimiter } from './pipeline.js';

export const SOURCE_WEBHOOK_GENERIC_MANIFEST: PowerModuleManifest = {
  id: 'source-webhook-generic',
  name: 'Generic Webhook Source',
  version: '0.1.0',
  kind: 'event_source',
  dependencies: [],
  reloadMode: 'hot_swap',
  uiMeta: [],
};

export class SourceWebhookGenericModule
  implements PowerModule<KernelContext>, EventSourceAdapter
{
  public readonly manifest = SOURCE_WEBHOOK_GENERIC_MANIFEST;
  public readonly sourceId = 'generic';

  private ctx: KernelContext | null = null;
  private rawEventsDao: RawEventsDao | null = null;
  private config: WebhookSourceConfig = WebhookSourceConfigSchema.parse({ source: 'generic' });
  private rateLimiter = new TokenBucketRateLimiter(30, 1, 300_000);

  constructor(initialConfig?: Partial<WebhookSourceConfig>) {
    if (initialConfig) {
      this.config = WebhookSourceConfigSchema.parse({ source: 'generic', ...initialConfig });
      this.rateLimiter = new TokenBucketRateLimiter(
        this.config.rateLimit.capacity,
        this.config.rateLimit.refillPerSec,
        this.config.rateLimit.stormAlertCooldownSec * 1000,
      );
    }
  }

  async init(ctx: KernelContext): Promise<void> {
    this.ctx = ctx;
    this.rawEventsDao = new RawEventsDao(ctx.db);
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
      summary: 'Generic 5-stage webhook pipeline ready',
      lastCheckedAtMs: Date.now(),
    };
  }

  private resolveSecret(): string | undefined {
    const account = this.config.auth.secretAccount;
    if (!account || !this.ctx) return undefined;
    return this.ctx.keychain.get(account);
  }

  async verifySignature(envelope: EdgeWebhookEnvelope): Promise<boolean> {
    const secret = this.resolveSecret();
    const pipeline = new GenericWebhookPipeline({
      config: this.config,
      ...(secret ? { secret } : {}),
      rateLimiter: this.rateLimiter,
      dryRun: true,
    });
    const res = pipeline.run(envelope);
    return res.stages[0]?.passed === true;
  }

  async prefilterAndEnrich(
    envelope: EdgeWebhookEnvelope,
  ): Promise<{ drop: boolean; dropReason?: string; enrichedPayload?: unknown }> {
    const secret = this.resolveSecret();
    const pipeline = new GenericWebhookPipeline({
      config: this.config,
      ...(secret ? { secret } : {}),
      ...(this.rawEventsDao ? { rawEventsDao: this.rawEventsDao } : {}),
      rateLimiter: this.rateLimiter,
    });
    const res = pipeline.run(envelope);
    return {
      drop: res.drop,
      ...(res.dropReason ? { dropReason: res.dropReason } : {}),
      ...(res.enrichedPayload !== undefined ? { enrichedPayload: res.enrichedPayload } : {}),
    };
  }
}

export { GenericWebhookPipeline, TokenBucketRateLimiter, verifyHmacSha256 } from './pipeline.js';
