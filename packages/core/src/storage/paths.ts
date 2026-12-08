import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HubError } from '@powerstation/shared';

export interface HubPaths {
  root: string;
  hubYaml: string;
  policyYaml: string;
  heartbeatMd: string;
  configDir: string;
  sourcesDir: string;
  projectsDir: string;
  modelsYaml: string;
  dingtalkYaml: string;
  routingRulesMd: string;
  mcpServersJson: string;
  cronYaml: string;
  memoryDir: string;
  userMd: string;
  memoryProjectsDir: string;
  skillsDir: string;
  skillsGlobalDir: string;
  skillsProjectsDir: string;
  sandboxDir: string;
  worktreesDir: string;
  runsDir: string;
  browserProfilesDir: string;
  dataDir: string;
  dbPath: string;
  backupsDir: string;
  logsDir: string;
  hubLogPath: string;
  runDir: string;
  consoleTokenPath: string;
  locksDir: string;
  auditArchiveDir: string;
}

export function expandTilde(inputPath: string): string {
  if (inputPath === '~') return os.homedir();
  if (inputPath.startsWith('~/')) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function resolveHubHome(overrideHome?: string): string {
  const raw = overrideHome ?? process.env['HUB_HOME'] ?? '~/.agent-hub';
  return path.resolve(expandTilde(raw));
}

export function getHubPaths(hubHome?: string): HubPaths {
  const root = resolveHubHome(hubHome);
  const configDir = path.join(root, 'config');
  const memoryDir = path.join(root, 'memory');
  const skillsDir = path.join(root, 'skills');
  const dataDir = path.join(root, 'data');
  const logsDir = path.join(root, 'logs');
  const runDir = path.join(root, 'run');

  return {
    root,
    hubYaml: path.join(root, 'hub.yaml'),
    policyYaml: path.join(root, 'policy.yaml'),
    heartbeatMd: path.join(root, 'HEARTBEAT.md'),
    configDir,
    sourcesDir: path.join(configDir, 'sources'),
    projectsDir: path.join(configDir, 'projects'),
    modelsYaml: path.join(configDir, 'models.yaml'),
    dingtalkYaml: path.join(configDir, 'dingtalk.yaml'),
    routingRulesMd: path.join(configDir, 'routing_rules.md'),
    mcpServersJson: path.join(configDir, 'mcp_servers.json'),
    cronYaml: path.join(configDir, 'cron.yaml'),
    memoryDir,
    userMd: path.join(memoryDir, 'USER.md'),
    memoryProjectsDir: path.join(memoryDir, 'projects'),
    skillsDir,
    skillsGlobalDir: path.join(skillsDir, 'global'),
    skillsProjectsDir: path.join(skillsDir, 'projects'),
    sandboxDir: path.join(root, 'sandbox'),
    worktreesDir: path.join(root, 'worktrees'),
    runsDir: path.join(root, 'runs'),
    browserProfilesDir: path.join(root, 'browser-profiles'),
    dataDir,
    dbPath: path.join(dataDir, 'hub.db'),
    backupsDir: path.join(root, 'backups'),
    logsDir,
    hubLogPath: path.join(logsDir, 'hub.log'),
    runDir,
    consoleTokenPath: path.join(runDir, 'console.token'),
    locksDir: path.join(root, 'locks'),
    auditArchiveDir: path.join(root, 'audit-archive'),
  };
}

/** S1-A Never Root 守卫（FR-SEC-06） */
export function assertNotRoot(): void {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    throw new HubError(
      'SEC_SANDBOX_VIOLATION',
      'S1-A security violation: MsAiPowerStation must never run as root (uid === 0).',
      500,
      false,
    );
  }
}

/** 严格按 FS-001 初始化 ~/.agent-hub 目录树与权限矩阵 */
export function ensureHubDirectories(hubHome?: string): HubPaths {
  const paths = getHubPaths(hubHome);
  const privateDirs = [
    paths.root,
    paths.configDir,
    paths.sourcesDir,
    paths.projectsDir,
    paths.memoryDir,
    paths.memoryProjectsDir,
    paths.skillsDir,
    paths.skillsGlobalDir,
    paths.skillsProjectsDir,
    paths.worktreesDir,
    paths.runsDir,
    paths.browserProfilesDir,
    paths.dataDir,
    paths.backupsDir,
    paths.logsDir,
    paths.runDir,
    paths.locksDir,
    paths.auditArchiveDir,
  ];

  for (const dir of privateDirs) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }

  fs.mkdirSync(paths.sandboxDir, { recursive: true, mode: 0o755 });
  fs.chmodSync(paths.sandboxDir, 0o755);

  return paths;
}
