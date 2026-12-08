import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {
  DingTalkConfigSchema,
  HubConfigSchema,
  HubError,
  McpServersSchema,
  ModelsConfigSchema,
  PolicyConfigSchema,
  ProjectConfigSchema,
  type DingTalkConfig,
  type HubConfig,
  type McpServersConfig,
  type ModelsConfig,
  type PolicyConfig,
  type ProjectConfig,
} from '@powerstation/shared';
import { ConfigGitSnapshotter, type ConfigCommitRecord } from '../storage/config-git.js';
import { ConfigWatcher } from '../storage/config-watcher.js';
import { atomicWriteFile, readFileWithEtag } from '../storage/fs-ssot.js';
import type { HubPaths } from '../storage/paths.js';
import type { TypedEventBus } from './event-bus.js';

export interface DomainFileDescriptor {
  domain: string;
  filePath: string;
  repoRelPath: string;
  format: 'yaml' | 'json' | 'markdown';
  mode: number;
  validate: (raw: string) => unknown;
}

/**
 * MOD-001 / CFG-001~003 统一配置总线：
 * - 统一收口 hub / policy / models / dingtalk / mcp / routing_rules / heartbeat / projects/:id / sources/:src
 * - 所有写入经 Zod 强校验 + ETag 乐观锁 + 原子写盘 + config/.git 自动快照 + config.reloaded 事件广播
 */
export class ConfigBus {
  private readonly paths: HubPaths;
  private readonly eventBus: TypedEventBus;
  private readonly snapshotter: ConfigGitSnapshotter;
  private readonly watcher: ConfigWatcher;
  private readonly cachedConfigs = new Map<string, { parsed: unknown; etag: string }>();

  constructor(params: {
    paths: HubPaths;
    eventBus: TypedEventBus;
    extraSecretProvider?: () => string[];
  }) {
    this.paths = params.paths;
    this.eventBus = params.eventBus;
    this.snapshotter = new ConfigGitSnapshotter(params.paths.configDir, params.extraSecretProvider);
    this.watcher = new ConfigWatcher([
      params.paths.hubYaml,
      params.paths.policyYaml,
      params.paths.heartbeatMd,
      params.paths.configDir,
    ]);
  }

  resolveDomain(domain: string): DomainFileDescriptor {
    switch (domain) {
      case 'hub':
        return {
          domain,
          filePath: this.paths.hubYaml,
          repoRelPath: '.snapshots/hub.yaml',
          format: 'yaml',
          mode: 0o600,
          validate: (raw) => HubConfigSchema.parse(YAML.parse(raw) ?? {}),
        };
      case 'policy':
        return {
          domain,
          filePath: this.paths.policyYaml,
          repoRelPath: '.snapshots/policy.yaml',
          format: 'yaml',
          mode: 0o600,
          validate: (raw) => PolicyConfigSchema.parse(YAML.parse(raw) ?? {}),
        };
      case 'models':
        return {
          domain,
          filePath: this.paths.modelsYaml,
          repoRelPath: 'models.yaml',
          format: 'yaml',
          mode: 0o600,
          validate: (raw) => ModelsConfigSchema.parse(YAML.parse(raw) ?? {}),
        };
      case 'dingtalk':
        return {
          domain,
          filePath: this.paths.dingtalkYaml,
          repoRelPath: 'dingtalk.yaml',
          format: 'yaml',
          mode: 0o600,
          validate: (raw) => DingTalkConfigSchema.parse(YAML.parse(raw) ?? {}),
        };
      case 'mcp':
        return {
          domain,
          filePath: this.paths.mcpServersJson,
          repoRelPath: 'mcp_servers.json',
          format: 'json',
          mode: 0o600,
          validate: (raw) => McpServersSchema.parse(JSON.parse(raw)),
        };
      case 'routing_rules':
        return {
          domain,
          filePath: this.paths.routingRulesMd,
          repoRelPath: 'routing_rules.md',
          format: 'markdown',
          mode: 0o644,
          validate: (raw) => raw,
        };
      case 'heartbeat':
        return {
          domain,
          filePath: this.paths.heartbeatMd,
          repoRelPath: '.snapshots/HEARTBEAT.md',
          format: 'markdown',
          mode: 0o644,
          validate: (raw) => raw,
        };
      default: {
        if (domain.startsWith('projects/')) {
          const repoId = domain.slice('projects/'.length);
          if (!/^[a-z0-9][a-z0-9._-]{0,40}$/.test(repoId)) {
            throw new HubError('CFG_VALIDATION_FAILED', `Invalid project repo_id "${repoId}"`, 400);
          }
          return {
            domain,
            filePath: path.join(this.paths.projectsDir, `${repoId}.yaml`),
            repoRelPath: `projects/${repoId}.yaml`,
            format: 'yaml',
            mode: 0o600,
            validate: (raw) => ProjectConfigSchema.parse(YAML.parse(raw) ?? {}),
          };
        }
        if (domain.startsWith('sources/')) {
          const source = domain.slice('sources/'.length);
          if (!/^[a-z0-9][a-z0-9._-]{0,40}$/.test(source)) {
            throw new HubError('CFG_VALIDATION_FAILED', `Invalid webhook source "${source}"`, 400);
          }
          return {
            domain,
            filePath: path.join(this.paths.sourcesDir, `${source}.yaml`),
            repoRelPath: `sources/${source}.yaml`,
            format: 'yaml',
            mode: 0o600,
            validate: (raw) => YAML.parse(raw) ?? {},
          };
        }
        throw new HubError('CFG_VALIDATION_FAILED', `Unknown config domain "${domain}"`, 404);
      }
    }
  }

  readRaw(domain: string): { content: string; parsed: unknown; etag: string; filePath: string } {
    const desc = this.resolveDomain(domain);
    const { content, etag } = readFileWithEtag(desc.filePath);
    const parsed = this.validateRaw(desc, content);
    this.cachedConfigs.set(domain, { parsed, etag });
    return { content, parsed, etag, filePath: desc.filePath };
  }

  getHubConfig(): HubConfig {
    return this.readRaw('hub').parsed as HubConfig;
  }

  getPolicyConfig(): PolicyConfig {
    return this.readRaw('policy').parsed as PolicyConfig;
  }

  getModelsConfig(): ModelsConfig {
    return this.readRaw('models').parsed as ModelsConfig;
  }

  getDingTalkConfig(): DingTalkConfig {
    return this.readRaw('dingtalk').parsed as DingTalkConfig;
  }

  getMcpServersConfig(): McpServersConfig {
    return this.readRaw('mcp').parsed as McpServersConfig;
  }

  getProjectConfig(repoId: string): ProjectConfig | undefined {
    const filePath = path.join(this.paths.projectsDir, `${repoId}.yaml`);
    if (!fs.existsSync(filePath)) return undefined;
    return this.readRaw(`projects/${repoId}`).parsed as ProjectConfig;
  }

  async writeRaw(params: {
    domain: string;
    content: string;
    expectedEtag?: string;
    source?: 'admin_ui' | 'external_fs' | 'rollback';
  }): Promise<{ etag: string; commitSha: string; parsed: unknown }> {
    const desc = this.resolveDomain(params.domain);
    const parsed = this.validateRaw(desc, params.content);
    this.snapshotter.assertNoPlaintextSecrets(params.content, desc.repoRelPath);

    const source = params.source ?? 'admin_ui';
    if (source === 'admin_ui') {
      this.watcher.suppressNext(desc.filePath);
    }

    const writeOpts =
      params.expectedEtag !== undefined
        ? { mode: desc.mode, expectedEtag: params.expectedEtag }
        : { mode: desc.mode };
    const { etag } = atomicWriteFile(desc.filePath, params.content, writeOpts);
    this.cachedConfigs.set(params.domain, { parsed, etag });

    const isInsideConfigDir = path
      .resolve(desc.filePath)
      .startsWith(path.resolve(this.paths.configDir) + path.sep);

    const commitSha = this.snapshotter.commitSnapshot({
      domain: params.domain,
      actor: source,
      etag,
      ...(isInsideConfigDir
        ? {}
        : { mirrorFile: { snapshotRelPath: desc.repoRelPath, content: params.content } }),
    });

    await this.eventBus.emit('config.reloaded', {
      domain: params.domain,
      filePath: desc.filePath,
      etag,
      source,
      valid: true,
    });

    return { etag, commitSha, parsed };
  }

  getHistory(limit = 20): ConfigCommitRecord[] {
    return this.snapshotter.getHistory(limit);
  }

  getDiff(commitSha: string, parentSha?: string): string {
    return this.snapshotter.getDiff(commitSha, parentSha);
  }

  async rollback(domain: string, commitSha: string): Promise<{ etag: string; commitSha: string }> {
    const desc = this.resolveDomain(domain);
    this.watcher.suppressNext(desc.filePath);
    const result = this.snapshotter.rollbackFile({
      commitSha,
      repoRelPath: desc.repoRelPath,
      targetFilePath: desc.filePath,
      domain,
      mode: desc.mode,
      validate: (raw) => {
        this.validateRaw(desc, raw);
      },
    });
    const parsed = this.validateRaw(desc, result.content);
    this.cachedConfigs.set(domain, { parsed, etag: result.etag });

    await this.eventBus.emit('config.reloaded', {
      domain,
      filePath: desc.filePath,
      etag: result.etag,
      source: 'rollback',
      valid: true,
    });

    return { etag: result.etag, commitSha: result.commitSha };
  }

  startWatching(): void {
    this.snapshotter.ensureRepo();
    this.watcher.onChange((ev) => {
      const domain = this.filePathToDomain(ev.filePath);
      if (!domain) return;
      try {
        const { etag } = this.readRaw(domain);
        void this.eventBus.emit('config.reloaded', {
          domain,
          filePath: ev.filePath,
          etag,
          source: 'external_fs',
          valid: true,
        });
      } catch (err) {
        void this.eventBus.emit('config.reloaded', {
          domain,
          filePath: ev.filePath,
          etag: '',
          source: 'external_fs',
          valid: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
    this.watcher.start();
  }

  async stopWatching(): Promise<void> {
    await this.watcher.stop();
  }

  private validateRaw(desc: DomainFileDescriptor, raw: string): unknown {
    try {
      return desc.validate(raw);
    } catch (err) {
      if (err instanceof HubError) throw err;
      throw new HubError(
        'CFG_VALIDATION_FAILED',
        `Config validation failed for "${desc.domain}": ${err instanceof Error ? err.message : String(err)}`,
        422,
        false,
        err,
      );
    }
  }

  private filePathToDomain(filePath: string): string | null {
    const resolved = path.resolve(filePath);
    if (resolved === path.resolve(this.paths.hubYaml)) return 'hub';
    if (resolved === path.resolve(this.paths.policyYaml)) return 'policy';
    if (resolved === path.resolve(this.paths.modelsYaml)) return 'models';
    if (resolved === path.resolve(this.paths.dingtalkYaml)) return 'dingtalk';
    if (resolved === path.resolve(this.paths.mcpServersJson)) return 'mcp';
    if (resolved === path.resolve(this.paths.routingRulesMd)) return 'routing_rules';
    if (resolved === path.resolve(this.paths.heartbeatMd)) return 'heartbeat';
    return null;
  }
}
