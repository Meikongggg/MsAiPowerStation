import {
  type ConfigFieldUiMeta,
  type ConsoleExtension,
  type ModuleRuntimeStatus,
  type PowerModule,
  type PowerModuleManifest,
} from '@powerstation/shared';
import type { KernelContext } from '../../kernel/power-kernel.js';
import { GeminiApiProvider, type FetchLike } from './provider.js';

export { GeminiApiProvider } from './provider.js';

const GEMINI_UI_META: ConfigFieldUiMeta[] = [
  {
    path: 'gemini.api_key',
    label: 'Google Gemini API Key',
    description: 'Google AI Studio API 密钥（仅存 macOS Keychain）',
    widget: 'secret-keychain',
    keychainAccount: 'gemini.api_key',
    group: 'gemini',
    order: 10,
    reloadMode: 'hot_swap',
    monotonicTighten: 'none',
  },
];

export const GEMINI_MANIFEST: PowerModuleManifest = {
  id: 'model-gemini-api',
  name: 'Gemini API Provider',
  version: '0.1.0',
  kind: 'model_provider',
  dependencies: [],
  configDomain: 'models',
  reloadMode: 'hot_swap',
  uiMeta: GEMINI_UI_META,
};

export class GeminiApiModule implements PowerModule<KernelContext> {
  public readonly manifest = GEMINI_MANIFEST;
  private ctx: KernelContext | null = null;
  private provider: GeminiApiProvider | null = null;
  private readonly fetchFn: FetchLike | undefined;

  constructor(options: { fetchFn?: FetchLike } = {}) {
    this.fetchFn = options.fetchFn;
  }

  async init(ctx: KernelContext): Promise<void> {
    this.ctx = ctx;
    this.provider = new GeminiApiProvider({
      getApiKey: () => ctx.keychain.get('gemini.api_key'),
      ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
    });
  }

  async start(): Promise<void> {
    if (!this.ctx || !this.provider) return;
    this.ctx.registry.registerModelProvider(this.provider);
    const ext: ConsoleExtension = {
      moduleId: this.manifest.id,
      sectionTitle: 'Google Gemini 原厂 API',
      getUiMeta: () => GEMINI_UI_META,
      runDiagnostic: async () => {
        try {
          const res = await this.provider!.testConnectivity();
          return {
            ok: res.ok,
            steps: [{ name: 'GET /v1beta/models', ok: res.ok, detail: res.detail }],
          };
        } catch (err) {
          const cause =
            err instanceof Error && err.cause instanceof Error
              ? ` (${err.cause.message})`
              : err instanceof Error && err.cause
                ? ` (${String(err.cause)})`
                : '';
          return {
            ok: false,
            steps: [
              {
                name: 'GET /v1beta/models',
                ok: false,
                detail: `${err instanceof Error ? err.message : String(err)}${cause}`,
              },
            ],
          };
        }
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
    this.ctx?.registry.unregisterModelProvider('gemini_api');
    this.ctx?.registry.unregisterConsoleExtension(this.manifest.id);
  }
}
