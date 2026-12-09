import path from 'node:path';
import {
  type ModuleRuntimeStatus,
  type PowerModule,
  type PowerModuleManifest,
  type ToolBundle,
  type ToolDefinitionSpec,
} from '@powerstation/shared';
import type { KernelContext } from '../../kernel/power-kernel.js';
import { PolicyGuard } from '../../security/policy-guard.js';
import { SecretRedactor } from '../../security/redactor.js';
import { SkillManager } from '../../skills/skill-manager.js';
import { executeListDir, executeReadFile } from './fs-read.js';
import { executeGuardedShell } from './shell-guarded.js';

export const TOOLS_CORE_MANIFEST: PowerModuleManifest = {
  id: 'tools-core',
  name: 'Core Local Tools',
  version: '0.1.0',
  kind: 'tool_bundle',
  dependencies: [],
  reloadMode: 'hot_swap',
  uiMeta: [],
};

const CORE_TOOLS: Array<ToolDefinitionSpec & { defaultRiskTier: 0 | 1 | 2 }> = [
  {
    name: 'list_dir',
    description: '列出指定目录下的文件与子目录（只读，Tier 0）',
    defaultRiskTier: 0,
    inputJsonSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标目录路径，默认为当前工作目录' },
      },
    },
  },
  {
    name: 'read_file',
    description: '读取指定文本文件内容（只读，自动脱敏，禁读敏感密钥路径）',
    defaultRiskTier: 0,
    inputJsonSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标文件路径' },
      },
      required: ['path'],
    },
  },
  {
    name: 'run_shell',
    description: '在 macOS Seatbelt 离线沙箱与独立进程组中执行 Shell 命令',
    defaultRiskTier: 1,
    inputJsonSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的 Shell 命令' },
      },
      required: ['command'],
    },
  },
  {
    name: 'load_skill',
    description: '按名称加载已批准的 ACTIVE Skill SOP（只读）',
    defaultRiskTier: 0,
    inputJsonSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Skill 名称' } },
      required: ['name'],
    },
  },
];

export class ToolsCoreModule implements PowerModule<KernelContext>, ToolBundle {
  public readonly manifest = TOOLS_CORE_MANIFEST;
  public readonly bundleId = 'tools-core';
  public readonly lazyStart = false;

  private ctx: KernelContext | null = null;
  private policyGuard: PolicyGuard | null = null;
  private redactor: SecretRedactor | null = null;
  private readonly allowDirectShellInTest: boolean;

  constructor(options: { allowDirectShellInTest?: boolean } = {}) {
    this.allowDirectShellInTest = options.allowDirectShellInTest ?? false;
  }

  async init(ctx: KernelContext): Promise<void> {
    this.ctx = ctx;
    this.policyGuard = new PolicyGuard(ctx.configBus.getPolicyConfig());
    this.redactor = new SecretRedactor(() => ctx.keychain.getLoadedSecretValues());
  }

  async start(): Promise<void> {
    this.ctx?.registry.registerToolBundle(this);
  }

  async stop(_reason: string): Promise<void> {
    this.ctx?.registry.unregisterToolBundle(this.bundleId);
  }

  async healthCheck(): Promise<ModuleRuntimeStatus> {
    return {
      moduleId: this.manifest.id,
      enabled: true,
      lifecycleState: 'RUNNING',
      health: 'HEALTHY',
      summary: 'read_file, list_dir, run_shell, load_skill ready',
      lastCheckedAtMs: Date.now(),
    };
  }

  async listTools(): Promise<Array<ToolDefinitionSpec & { defaultRiskTier: 0 | 1 | 2 }>> {
    return CORE_TOOLS;
  }

  async executeTool(
    toolName: string,
    args: Record<string, unknown>,
    execCtx: {
      sessionId: string;
      runId: string;
      worktreePath?: string;
      abortSignal?: AbortSignal;
      injectIgnoreScripts?: boolean;
    },
  ): Promise<{ content: string; isError?: boolean }> {
    if (!this.ctx || !this.policyGuard || !this.redactor) {
      return { content: 'tools-core not initialized', isError: true };
    }

    const cwd = execCtx.worktreePath ?? path.join(this.ctx.paths.runsDir, execCtx.runId, 'sandbox-cwd');

    if (toolName === 'read_file') {
      return executeReadFile(args, { policyGuard: this.policyGuard, redactor: this.redactor, cwd });
    }
    if (toolName === 'list_dir') {
      return executeListDir(args, { policyGuard: this.policyGuard, redactor: this.redactor, cwd });
    }
    if (toolName === 'run_shell') {
      const command = typeof args['command'] === 'string' ? args['command'] : '';
      if (!command.trim()) {
        return { content: 'Error: missing required string argument "command"', isError: true };
      }
      const res = await executeGuardedShell({
        command,
        runId: execCtx.runId,
        sandboxDir: this.ctx.paths.sandboxDir,
        writableDir: cwd,
        redactor: this.redactor,
        ...(execCtx.injectIgnoreScripts ? { injectIgnoreScripts: true } : {}),
        ...(execCtx.abortSignal ? { abortSignal: execCtx.abortSignal } : {}),
        ...(this.allowDirectShellInTest ? { allowDirectForNestedSandboxTest: true } : {}),
      });
      return { content: res.content, isError: res.isError };
    }
    if (toolName === 'load_skill') {
      const name = args['name'];
      if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-_]{1,63}$/.test(name)) return { content: 'Invalid Skill name', isError: true };
      const manager = new SkillManager(this.ctx.paths.skillsDir, this.ctx.db);
      const skill = manager.listSkills().find((entry) => entry.name === name && entry.status === 'ACTIVE');
      if (!skill) return { content: 'Skill not found or inactive', isError: true };
      manager.recordUsage(skill.skillId, true);
      return { content: this.redactor.redactText(skill.markdown).redacted };
    }

    return { content: `Unknown tool "${toolName}" in tools-core`, isError: true };
  }
}
