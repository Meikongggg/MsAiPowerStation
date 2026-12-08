import type {
  ConsoleExtension,
  ModuleRuntimeStatus,
  PowerModule,
  PowerModuleManifest,
} from '@powerstation/shared';
import type { KernelContext } from '../../kernel/power-kernel.js';
import { OllamaLocalProvider, type OllamaProviderOptions } from './provider.js';

export { OllamaLocalProvider } from './provider.js';

export const OLLAMA_MANIFEST: PowerModuleManifest = {
  id: 'model-ollama',
  name: 'Ollama Local (L0 Offline)',
  version: '0.1.0',
  kind: 'model_provider',
  dependencies: [],
  configDomain: 'models',
  reloadMode: 'hot_swap',
  uiMeta: [],
};

export class OllamaModule implements PowerModule<KernelContext> {
  public readonly manifest = OLLAMA_MANIFEST;
  private ctx: KernelContext | null = null;
  private provider: OllamaLocalProvider | null = null;
  private readonly options: OllamaProviderOptions;

  constructor(options: OllamaProviderOptions = {}) {
    this.options = options;
  }

  async init(ctx: KernelContext): Promise<void> {
    this.ctx = ctx;
    this.provider = new OllamaLocalProvider(this.options);
  }

  async start(): Promise<void> {
    if (!this.ctx || !this.provider) return;
    this.ctx.registry.registerModelProvider(this.provider);
    const ext: ConsoleExtension = {
      moduleId: this.manifest.id,
      sectionTitle: 'Ollama 本地 L0 离线兜底',
      getUiMeta: () => [],
      runDiagnostic: async () => {
        const res = await this.provider!.testConnectivity();
        return {
          ok: res.ok,
          steps: [{ name: 'GET /api/tags', ok: res.ok, detail: res.detail }],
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
    this.ctx?.registry.unregisterModelProvider('ollama_local');
    this.ctx?.registry.unregisterConsoleExtension(this.manifest.id);
  }
}
