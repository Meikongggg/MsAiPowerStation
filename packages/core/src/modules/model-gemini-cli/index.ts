import type {
  ConsoleExtension,
  ModuleRuntimeStatus,
  PowerModule,
  PowerModuleManifest,
} from '@powerstation/shared';
import type { KernelContext } from '../../kernel/power-kernel.js';
import { CliQuotaManager } from '../../model/cli-quota-manager.js';
import { GeminiCliProvider, type GeminiCliProviderOptions } from './provider.js';
import { probeGeminiCliBinary } from './runner.js';

export { GeminiCliProvider } from './provider.js';
export { probeGeminiCliBinary, runGeminiCliProcess } from './runner.js';

export const GEMINI_CLI_MANIFEST: PowerModuleManifest = {
  id: 'model-gemini-cli',
  name: 'Antigravity CLI (Google AI Pro)',
  version: '0.2.0',
  kind: 'model_provider',
  dependencies: [],
  configDomain: 'models',
  reloadMode: 'hot_swap',
  uiMeta: [],
};

export class GeminiCliModule implements PowerModule<KernelContext> {
  public readonly manifest = GEMINI_CLI_MANIFEST;
  private ctx: KernelContext | null = null;
  private provider: GeminiCliProvider | null = null;
  private readonly options: Omit<GeminiCliProviderOptions, 'quotaManager'>;

  constructor(options: Omit<GeminiCliProviderOptions, 'quotaManager'> = {}) {
    this.options = options;
  }

  async init(ctx: KernelContext): Promise<void> {
    this.ctx = ctx;
    const quotaManager = new CliQuotaManager(ctx.daos.cliQuota);
    this.provider = new GeminiCliProvider({
      ...this.options,
      quotaManager,
    });
  }

  async start(): Promise<void> {
    if (!this.ctx || !this.provider) return;
    this.ctx.registry.registerModelProvider(this.provider);
    const bin = this.options.bin ?? 'agy';
    const ext: ConsoleExtension = {
      moduleId: this.manifest.id,
      sectionTitle: 'Google Antigravity CLI / agy (Pro 订阅池)',
      getUiMeta: () => [],
      runDiagnostic: async () => {
        const res = this.options.probeBin ? this.options.probeBin() : probeGeminiCliBinary(bin);
        return {
          ok: res.ok,
          steps: [{ name: `${bin} --version`, ok: res.ok, detail: res.detail }],
        };
      },
    };
    this.ctx.registry.registerConsoleExtension(ext);
  }

  async healthCheck(): Promise<ModuleRuntimeStatus> {
    if (!this.provider) {
      return {
        moduleId: this.manifest.id,
        enabled: true,
        lifecycleState: 'STOPPED',
        health: 'DISABLED',
        lastCheckedAtMs: Date.now(),
      };
    }
    return this.provider.probeHealth();
  }

  async stop(_reason: string): Promise<void> {
    this.ctx?.registry.unregisterModelProvider('gemini_cli');
    this.ctx?.registry.unregisterConsoleExtension(this.manifest.id);
  }
}
