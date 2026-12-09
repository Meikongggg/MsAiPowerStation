import {
  type ModuleRuntimeStatus,
  type PowerModule,
  type PowerModuleManifest,
  type ToolBundle,
  type ToolDefinitionSpec,
} from '@powerstation/shared';
import type { KernelContext } from '../../kernel/power-kernel.js';
import { SecretRedactor } from '../../security/redactor.js';
import { WorktreesDao } from '../../db/index.js';
import { WorktreeManager } from './manager.js';

export const TOOLS_WORKTREE_MANIFEST: PowerModuleManifest = {
  id: 'tools-worktree',
  name: 'Git Worktree Isolation Tools',
  version: '0.1.0',
  kind: 'tool_bundle',
  dependencies: [],
  reloadMode: 'hot_swap',
  uiMeta: [],
};

const WORKTREE_TOOLS: Array<ToolDefinitionSpec & { defaultRiskTier: 0 | 1 | 2 }> = [
  {
    name: 'worktree_status',
    description: '查看当前隔离 Worktree 的分支、未提交改动与未推送提交状态（只读，Tier 0）',
    defaultRiskTier: 0,
    inputJsonSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '目标任务 runId' },
      },
      required: ['runId'],
    },
  },
  {
    name: 'worktree_pre_push_scan',
    description: '推送前对 Worktree Diff 执行密钥泄漏扫描，命中密钥直接 Tier 2 阻断',
    defaultRiskTier: 0,
    inputJsonSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '目标任务 runId' },
      },
      required: ['runId'],
    },
  },
];

export class ToolsWorktreeModule implements PowerModule<KernelContext>, ToolBundle {
  public readonly manifest = TOOLS_WORKTREE_MANIFEST;
  public readonly bundleId = 'tools-worktree';
  public readonly lazyStart = false;

  private ctx: KernelContext | null = null;
  private manager: WorktreeManager | null = null;
  private dao: WorktreesDao | null = null;

  async init(ctx: KernelContext): Promise<void> {
    this.ctx = ctx;
    this.dao = new WorktreesDao(ctx.db);
    this.manager = new WorktreeManager({
      hubRoot: ctx.paths.root,
      worktreesDao: this.dao,
      redactor: new SecretRedactor(() => ctx.keychain.getLoadedSecretValues()),
    });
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
      lifecycleState: this.manager ? 'RUNNING' : 'STOPPED',
      health: 'HEALTHY',
      summary: 'Worktree isolation & safe GC ready',
      lastCheckedAtMs: Date.now(),
    };
  }

  getManager(): WorktreeManager {
    if (!this.manager) {
      throw new Error('ToolsWorktreeModule is not initialized');
    }
    return this.manager;
  }

  async listTools(): Promise<Array<ToolDefinitionSpec & { defaultRiskTier: 0 | 1 | 2 }>> {
    return WORKTREE_TOOLS;
  }

  async executeTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ content: string; isError?: boolean }> {
    if (!this.manager || !this.dao || !this.ctx) {
      return { content: 'tools-worktree module not initialized', isError: true };
    }
    const runId = typeof args['runId'] === 'string' ? args['runId'] : '';
    const row = this.dao.getByRunId(runId);
    if (!row) {
      return { content: `Worktree not found for runId: ${runId}`, isError: true };
    }

    if (name === 'worktree_status') {
      const dirty = this.manager.getDirtyState(row.worktree_path, row.base_commit);
      return {
        content: JSON.stringify({
          runId: row.run_id,
          branch: row.branch_name,
          status: row.status,
          hasUncommitted: dirty.hasUncommitted,
          unpushedCommits: dirty.unpushedCommits,
        }),
      };
    }

    if (name === 'worktree_pre_push_scan') {
      try {
        const res = this.manager.scanDiffForSecrets(row.worktree_path, row.base_commit);
        return { content: JSON.stringify({ clean: res.clean, diffBytes: res.diff.length }) };
      } catch (err) {
        return { content: err instanceof Error ? err.message : String(err), isError: true };
      }
    }

    return { content: `Unknown tool: ${name}`, isError: true };
  }
}

export { WorktreeManager, buildAgentBranchName } from './manager.js';
export { acquireRepoLock, computeRepoLockPath } from './repo-lock.js';
