import type {
  ConsoleExtension,
  ModuleRuntimeStatus,
  PowerModule,
  PowerModuleManifest,
} from '@powerstation/shared';
import type { KernelContext } from '../../kernel/power-kernel.js';
import { CliQuotaManager } from '../../model/cli-quota-manager.js';
import { CodexCliProvider, type CodexCliProviderOptions } from './provider.js';
import { probeCodexBinary } from './runner.js';

export { CodexCliProvider } from './provider.js';
export { probeCodexBinary, runCodexCliProcess } from './runner.js';

export const CODEX_CLI_MANIFEST: PowerModuleManifest = {
  id: 'model-codex-cli',
  name: 'Codex CLI (ChatGPT Pro)',
  version: '0.1.0',
  kind: 'model_provider',
  dependencies: [],
  configDomain: 'models',
  reloadMode: 'hot_swap',
  uiMeta: [],
};

export class CodexCliModule implements PowerModule<KernelContext> {
  public readonly manifest = CODEX_CLI_MANIFEST;
  private ctx: KernelContext | null = null;
  private provider: CodexCliProvider | null = null;
  private readonly options: Omit<CodexCliProviderOptions, 'quotaManager'>;

  constructor(options: Omit<CodexCliProviderOptions, 'quotaManager'> = {}) {
    this.options = options;
  }

  async init(ctx: KernelContext): Promise<void> {
    this.ctx = ctx;
    const quotaManager = new CliQuotaManager(ctx.daos.cliQuota);
    this.provider = new CodexCliProvider({
      ...this.options,
      quotaManager,
    });
  }

  async start(): Promise<void> {
    if (!this.ctx || !this.provider) return;
    this.ctx.registry.registerModelProvider(this.provider);
    const bin = this.options.bin ?? 'codex';
    const ext: ConsoleExtension = {
      moduleId: this.manifest.id,
      sectionTitle: 'OpenAI Codex CLI (Pro 订阅池)',
      getUiMeta: () => [],
      runDiagnostic: async () => {
        const res = this.options.probeBin ? this.options.probeBin() : probeCodexBinary(bin);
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
    this.ctx?.registry.unregisterModelProvider('codex_cli');
    this.ctx?.registry.unregisterConsoleExtension(this.manifest.id);
  }
}
