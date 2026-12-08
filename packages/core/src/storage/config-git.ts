import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HubError } from '@powerstation/shared';
import { atomicWriteFile } from './fs-ssot.js';

export interface ConfigCommitRecord {
  sha: string;
  shortSha: string;
  message: string;
  timestampIso: string;
}

const SECRET_PRECHECK_PATTERNS: RegExp[] = [
  /sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/,
  /sk-ant-[A-Za-z0-9_-]{20,}/,
  /AIza[0-9A-Za-z_-]{35}/,
  /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}/,
  /github_pat_[A-Za-z0-9_]{22,}/,
  /(?:AKIA|ASIA)[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

const DEFAULT_GITIGNORE = [
  '*.key',
  '*.pem',
  '*.secret',
  '*.token',
  '.env',
  '.env.*',
  '*.tmp.*',
  '.DS_Store',
  '',
].join('\n');

/**
 * CFG-003 ~/.agent-hub/config/.git/ 本地 Git 自动快照与一键回滚管理器。
 * - 严禁纳入 Keychain 密钥或明文凭据（提交前强制 Secret 预检）。
 * - 严禁配置 remote 推送至外部。
 */
export class ConfigGitSnapshotter {
  private readonly configDir: string;
  private readonly extraSecretPatterns: () => string[];

  constructor(configDir: string, extraSecretPatterns: () => string[] = () => []) {
    this.configDir = configDir;
    this.extraSecretPatterns = extraSecretPatterns;
  }

  private gitRaw(args: string[]): string {
    return execFileSync('git', ['-C', this.configDir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'MsAiPowerStation',
        GIT_AUTHOR_EMAIL: 'hub@localhost',
        GIT_COMMITTER_NAME: 'MsAiPowerStation',
        GIT_COMMITTER_EMAIL: 'hub@localhost',
      },
    });
  }

  private git(args: string[]): string {
    return this.gitRaw(args).trim();
  }

  ensureRepo(): void {
    fs.mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    const gitDir = path.join(this.configDir, '.git');
    if (!fs.existsSync(gitDir)) {
      this.git(['init', '-q']);
      const gitignorePath = path.join(this.configDir, '.gitignore');
      atomicWriteFile(gitignorePath, DEFAULT_GITIGNORE, { mode: 0o600 });
      this.git(['add', '.gitignore']);
      this.git(['commit', '-q', '-m', 'chore(config): initialize local config snapshot repo']);
    }
  }

  /** 预检即将入库的文件文本，杜绝明文凭据进入 config/.git */
  assertNoPlaintextSecrets(content: string, label: string): void {
    for (const pat of SECRET_PRECHECK_PATTERNS) {
      if (pat.test(content)) {
        throw new HubError(
          'SEC_POLICY_DENIED_TIER2',
          `Refusing config snapshot for "${label}": detected plaintext secret pattern.`,
          422,
        );
      }
    }
    for (const secret of this.extraSecretPatterns()) {
      if (secret.length >= 8 && content.includes(secret)) {
        throw new HubError(
          'SEC_POLICY_DENIED_TIER2',
          `Refusing config snapshot for "${label}": detected loaded Keychain secret.`,
          422,
        );
      }
    }
  }

  /**
   * 同步根级受控配置（如 hub.yaml / policy.yaml）镜像至 config/.snapshots/ 并提交 Git 快照。
   * 返回新 commit SHA（若无变化返回当前 HEAD SHA）。
   */
  commitSnapshot(params: {
    domain: string;
    actor: 'admin_ui' | 'external_fs' | 'rollback' | 'bootstrap';
    etag: string;
    mirrorFile?: { snapshotRelPath: string; content: string };
  }): string {
    this.ensureRepo();

    if (params.mirrorFile) {
      this.assertNoPlaintextSecrets(params.mirrorFile.content, params.mirrorFile.snapshotRelPath);
      const dest = path.join(this.configDir, params.mirrorFile.snapshotRelPath);
      atomicWriteFile(dest, params.mirrorFile.content, { mode: 0o600 });
    }

    // Check staged/unstaged text files inside configDir before committing
    const status = this.git(['status', '--porcelain']);
    if (!status) {
      return this.git(['rev-parse', 'HEAD']);
    }

    for (const line of status.split('\n')) {
      const rel = line.slice(3).trim();
      if (!rel || rel.startsWith('.git')) continue;
      const fullPath = path.join(this.configDir, rel);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const text = fs.readFileSync(fullPath, 'utf8');
        this.assertNoPlaintextSecrets(text, rel);
      }
    }

    this.git(['add', '-A']);
    const shortEtag = params.etag.slice(0, 8);
    const msg = `config(${params.domain}): updated via ${params.actor} [etag:${shortEtag}]`;
    this.git(['commit', '-q', '-m', msg]);
    return this.git(['rev-parse', 'HEAD']);
  }

  getHistory(limit = 20): ConfigCommitRecord[] {
    this.ensureRepo();
    const raw = this.git([
      'log',
      `-n`,
      String(limit),
      '--pretty=format:%H%x1f%h%x1f%s%x1f%aI',
    ]);
    if (!raw) return [];
    return raw.split('\n').map((line) => {
      const [sha = '', shortSha = '', message = '', timestampIso = ''] = line.split('\x1f');
      return { sha, shortSha, message, timestampIso };
    });
  }

  getDiff(commitSha: string, parentOrTargetSha?: string): string {
    this.ensureRepo();
    if (parentOrTargetSha) {
      return this.gitRaw(['diff', parentOrTargetSha, commitSha]);
    }
    return this.gitRaw(['show', '--format=', commitSha]);
  }

  getFileAtCommit(commitSha: string, relPath: string): string {
    this.ensureRepo();
    return this.gitRaw(['show', `${commitSha}:${relPath}`]);
  }

  /**
   * 一键回滚：先读取历史版本在内存中执行校验函数（防回滚到不兼容旧格式），
   * 通过后原子恢复目标文件并生成新的 revert commit。
   */
  rollbackFile(params: {
    commitSha: string;
    repoRelPath: string;
    targetFilePath: string;
    domain: string;
    mode?: number;
    validate: (content: string) => void;
  }): { content: string; etag: string; commitSha: string } {
    this.ensureRepo();
    const historicalContent = this.getFileAtCommit(params.commitSha, params.repoRelPath);
    params.validate(historicalContent);
    this.assertNoPlaintextSecrets(historicalContent, params.repoRelPath);

    const { etag } = atomicWriteFile(params.targetFilePath, historicalContent, {
      mode: params.mode ?? 0o600,
    });

    const isInsideConfigDir = path
      .resolve(params.targetFilePath)
      .startsWith(path.resolve(this.configDir) + path.sep);

    const newCommitSha = this.commitSnapshot({
      domain: params.domain,
      actor: 'rollback',
      etag,
      ...(isInsideConfigDir
        ? {}
        : { mirrorFile: { snapshotRelPath: params.repoRelPath, content: historicalContent } }),
    });

    return { content: historicalContent, etag, commitSha: newCommitSha };
  }
}
