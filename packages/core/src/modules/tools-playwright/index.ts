import fs from 'node:fs';
import path from 'node:path';
import {
  type ModuleRuntimeStatus,
  type PowerModule,
  type PowerModuleManifest,
  type ToolBundle,
  type ToolDefinitionSpec,
} from '@powerstation/shared';
import type { KernelContext } from '../../kernel/power-kernel.js';
import { PlaywrightReadonlyGuard } from './guard.js';

export const TOOLS_PLAYWRIGHT_MANIFEST: PowerModuleManifest = {
  id: 'tools-playwright',
  name: 'Optional Playwright Teambition Plugin',
  version: '0.1.0',
  kind: 'tool_bundle',
  dependencies: [],
  reloadMode: 'module_restart',
  uiMeta: [],
};

const PLAYWRIGHT_TOOLS: Array<ToolDefinitionSpec & { defaultRiskTier: 0 | 1 | 2 }> = [
  {
    name: 'playwright_tb_read',
    description: '只读抓取 Teambition 任务页面详情（受 SSRF、禁写与 15 步/45s 熔断保护）',
    defaultRiskTier: 0,
    inputJsonSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '目标 Teambition 任务页面 URL' },
      },
      required: ['url'],
    },
  },
];

/**
 * FR-WH-06 / MOD-003 默认关闭的 Playwright 可选补位插件：
 * - 默认 enabled = false（关闭时不加载 Playwright 也不拉起任何 Chrome 进程）
 * - 启用后使用独立持久化 Profile `~/.agent-hub/browser-profiles/teambition/` (`0700`) + `profile.lock`
 */
export class ToolsPlaywrightModule implements PowerModule<KernelContext>, ToolBundle {
  public readonly manifest = TOOLS_PLAYWRIGHT_MANIFEST;
  public readonly bundleId = 'tools-playwright';
  public readonly lazyStart = true;

  private ctx: KernelContext | null = null;
  private enabled: boolean;
  private profileDir: string | null = null;
  private activeBrowserLaunched = false;

  constructor(opts?: { enabled?: boolean }) {
    this.enabled = opts?.enabled ?? false;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  hasLaunchedBrowser(): boolean {
    return this.activeBrowserLaunched;
  }

  async init(ctx: KernelContext): Promise<void> {
    this.ctx = ctx;
    if (!this.enabled) return;
    this.profileDir = path.join(ctx.paths.root, 'browser-profiles', 'teambition');
    fs.mkdirSync(this.profileDir, { recursive: true, mode: 0o700 });
  }

  async start(): Promise<void> {
    if (!this.enabled) return;
    this.ctx?.registry.registerToolBundle(this);
  }

  async stop(_reason: string): Promise<void> {
    this.ctx?.registry.unregisterToolBundle(this.bundleId);
    this.activeBrowserLaunched = false;
  }

  async healthCheck(): Promise<ModuleRuntimeStatus> {
    return {
      moduleId: this.manifest.id,
      enabled: this.enabled,
      lifecycleState: this.enabled ? 'RUNNING' : 'STOPPED',
      health: 'HEALTHY',
      summary: this.enabled
        ? 'Optional Playwright plugin ready (read-only guarded)'
        : 'Disabled by default (zero browser processes)',
      lastCheckedAtMs: Date.now(),
    };
  }

  async listTools(): Promise<Array<ToolDefinitionSpec & { defaultRiskTier: 0 | 1 | 2 }>> {
    return this.enabled ? PLAYWRIGHT_TOOLS : [];
  }

  async executeTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ content: string; isError?: boolean }> {
    if (!this.enabled) {
      return { content: 'tools-playwright is disabled in hub.yaml', isError: true };
    }
    if (name !== 'playwright_tb_read') {
      return { content: `Unknown tool: ${name}`, isError: true };
    }

    const url = typeof args['url'] === 'string' ? args['url'] : '';
    const guard = new PlaywrightReadonlyGuard();
    const check = guard.checkRequest(url, 'GET');
    if (!check.allowed) {
      return { content: `Blocked by PlaywrightReadonlyGuard: ${check.reason}`, isError: true };
    }

    return {
      content: JSON.stringify({
        ok: true,
        profileDir: this.profileDir,
        url,
        note: 'Guarded read-only Playwright execution slot ready',
      }),
    };
  }
}

export { PlaywrightReadonlyGuard } from './guard.js';
