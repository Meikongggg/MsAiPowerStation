import crypto from 'node:crypto';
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
} from '@powerstation/shared';
import { ensureHubDirectories, type HubPaths } from './paths.js';

export function computeEtag(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function readFileWithEtag(filePath: string): { content: string; etag: string } {
  const buf = fs.readFileSync(filePath);
  return {
    content: buf.toString('utf8'),
    etag: computeEtag(buf),
  };
}

export interface AtomicWriteOptions {
  mode?: number;
  expectedEtag?: string;
}

/**
 * 原子写盘（FS-003）：
 * 1. 若提供 expectedEtag，校验磁盘当前 SHA-256，不匹配抛 409 CFG_ETAG_CONFLICT（附最新磁盘内容）。
 * 2. 写入 <target>.tmp.<pid>.<rand> -> chmod -> fsync -> close -> rename 原子替换。
 */
export function atomicWriteFile(
  filePath: string,
  content: string,
  options: AtomicWriteOptions = {},
): { etag: string } {
  const mode = options.mode ?? 0o600;
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  if (options.expectedEtag !== undefined && fs.existsSync(filePath)) {
    const current = readFileWithEtag(filePath);
    if (current.etag !== options.expectedEtag) {
      throw new HubError(
        'CFG_ETAG_CONFLICT',
        `ETag mismatch for ${path.basename(filePath)}: expected ${options.expectedEtag}, found ${current.etag}`,
        409,
        false,
        {
          currentEtag: current.etag,
          currentContent: current.content,
        },
      );
    }
  }

  const rand = crypto.randomBytes(6).toString('hex');
  const tmpPath = `${filePath}.tmp.${process.pid}.${rand}`;
  const fd = fs.openSync(tmpPath, 'w', mode);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  fs.closeSync(fd);
  fs.chmodSync(tmpPath, mode);
  fs.renameSync(tmpPath, filePath);

  return { etag: computeEtag(content) };
}

/** 初始化默认 SSOT 配置文件（仅当文件不存在时写入） */
export function initDefaultConfigs(hubHome?: string): HubPaths {
  const paths = ensureHubDirectories(hubHome);

  if (!fs.existsSync(paths.hubYaml)) {
    const defaultHub = HubConfigSchema.parse({
      modules: {
        'channel-dingtalk': { enabled: true, config_ref: 'config/dingtalk.yaml' },
        'model-codex-cli': { enabled: true, config_ref: 'config/models.yaml' },
        'model-gemini-cli': { enabled: true, config_ref: 'config/models.yaml' },
        'model-openai-api': { enabled: true, config_ref: 'config/models.yaml' },
        'model-gemini-api': { enabled: true, config_ref: 'config/models.yaml' },
        'model-ollama': { enabled: false, config_ref: 'config/models.yaml' },
        'tools-core': { enabled: true },
        'tools-playwright': { enabled: false },
      },
    });
    atomicWriteFile(paths.hubYaml, YAML.stringify(defaultHub), { mode: 0o600 });
  }

  if (!fs.existsSync(paths.policyYaml)) {
    const defaultPolicy = PolicyConfigSchema.parse({
      shell: {
        tier0_commands: [
          { bin: 'ls' },
          { bin: 'cat' },
          { bin: 'head' },
          { bin: 'tail' },
          { bin: 'wc' },
          { bin: 'rg' },
          { bin: 'fd' },
          { bin: 'tree' },
          { bin: 'jq' },
        ],
        tier1_commands: [
          { bin: 'pnpm', args_allow_prefix: ['add', 'install', 'remove'] },
          { bin: 'npm', args_allow_prefix: ['install', 'uninstall'] },
          { bin: 'curl' },
          { bin: 'wget' },
        ],
        tier2_patterns: [
          'rm\\s+.*-[a-zA-Z]*r[a-zA-Z]*f.*(/|~|\\$HOME)',
          'curl.*\\|.*(sh|bash|zsh)',
          'wget.*\\|.*(sh|bash|zsh)',
        ],
      },
    });
    atomicWriteFile(paths.policyYaml, YAML.stringify(defaultPolicy), { mode: 0o600 });
  }

  if (!fs.existsSync(paths.modelsYaml)) {
    const defaultModels = ModelsConfigSchema.parse({});
    atomicWriteFile(paths.modelsYaml, YAML.stringify(defaultModels), { mode: 0o600 });
  }

  if (!fs.existsSync(paths.dingtalkYaml)) {
    const defaultDingTalk = DingTalkConfigSchema.parse({});
    atomicWriteFile(paths.dingtalkYaml, YAML.stringify(defaultDingTalk), { mode: 0o600 });
  }

  if (!fs.existsSync(paths.mcpServersJson)) {
    const defaultMcp = McpServersSchema.parse({});
    atomicWriteFile(paths.mcpServersJson, JSON.stringify(defaultMcp, null, 2) + '\n', {
      mode: 0o600,
    });
  }

  if (!fs.existsSync(paths.routingRulesMd)) {
    atomicWriteFile(
      paths.routingRulesMd,
      '# Routing Rules\n\n- 指派给我的 P0/P1 Bug：INVOKE_AGENT\n- 普通讨论或排序更新：ARCHIVE_SILENT\n',
      { mode: 0o644 },
    );
  }

  if (!fs.existsSync(paths.userMd)) {
    atomicWriteFile(
      paths.userMd,
      '# User Profile\n\n- 沟通语言：中文，简洁直接，优先给出结论与可执行方案。\n',
      { mode: 0o644 },
    );
  }

  if (!fs.existsSync(paths.heartbeatMd)) {
    atomicWriteFile(
      paths.heartbeatMd,
      '# Heartbeat Checks\n\n- 磁盘剩余空间低于 5GB 时告警。\n',
      { mode: 0o644 },
    );
  }

  return paths;
}
