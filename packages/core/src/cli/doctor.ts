import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AuditLogDao, openHubDatabase, runMigrations } from '../db/index.js';
import { ensureSeatbeltProfile } from '../security/seatbelt.js';
import { initDefaultConfigs } from '../storage/fs-ssot.js';
import { KeychainStore, type KeychainBackend } from '../storage/keychain.js';
import { getHubPaths } from '../storage/paths.js';

export interface DoctorCheckResult {
  name: string;
  status: 'PASS' | 'WARN' | 'FAIL';
  detail: string;
  fixHint?: string;
}

/**
 * T1.15 / FR-OBS-03 `hub doctor` 基础体检命令：
 * 即使主服务未启动，也可只读离线检查环境、权限、SQLite WAL、Seatbelt、Keychain 与 S1-A 边界。
 */
export function runDoctorChecks(options: {
  hubHome?: string;
  keychainBackend?: KeychainBackend;
} = {}): DoctorCheckResult[] {
  const results: DoctorCheckResult[] = [];

  // 1. Node 22+
  const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  results.push({
    name: 'Node.js Runtime (>=22)',
    status: major >= 22 ? 'PASS' : 'FAIL',
    detail: `v${process.versions.node}`,
    ...(major < 22 ? { fixHint: 'brew install node@22' } : {}),
  });

  // 2. S1-A Never Root
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  results.push({
    name: 'S1-A Never Root',
    status: isRoot ? 'FAIL' : 'PASS',
    detail: isRoot ? 'Running as root (uid=0) is forbidden' : `uid=${process.getuid?.() ?? 'n/a'}`,
  });

  // 3. S1-A TCC / Full Disk Access check (reading ~/Library/Safari/History.db should NOT succeed)
  const safariHistory = path.join(os.homedir(), 'Library/Safari/History.db');
  let hasFullDiskAccess = false;
  try {
    fs.accessSync(safariHistory, fs.constants.R_OK);
    hasFullDiskAccess = true;
  } catch {
    hasFullDiskAccess = false;
  }
  results.push({
    name: 'S1-A No Full Disk Access',
    status: hasFullDiskAccess ? 'WARN' : 'PASS',
    detail: hasFullDiskAccess
      ? 'Current terminal/process can read Safari History (FDA may be granted)'
      : 'TCC restricted as recommended',
    ...(hasFullDiskAccess
      ? { fixHint: '系统设置 → 隐私与安全性 → 完全磁盘访问权限 → 取消勾选终端与 Node' }
      : {}),
  });

  // 4. ~/.agent-hub directory permissions
  const paths = getHubPaths(options.hubHome);
  if (!fs.existsSync(paths.root)) {
    initDefaultConfigs(options.hubHome);
  }
  const rootMode = fs.statSync(paths.root).mode & 0o777;
  results.push({
    name: 'Hub Home Directory Permissions',
    status: rootMode === 0o700 ? 'PASS' : 'WARN',
    detail: `${paths.root} (mode 0${rootMode.toString(8)})`,
    ...(rootMode !== 0o700 ? { fixHint: `chmod 700 "${paths.root}"` } : {}),
  });

  // 5. macOS Seatbelt sandbox-exec & agent-shell.sb
  const hasSandboxExec = fs.existsSync('/usr/bin/sandbox-exec');
  const sbProfile = ensureSeatbeltProfile(paths.sandboxDir);
  results.push({
    name: 'macOS Seatbelt Sandbox',
    status: hasSandboxExec && fs.existsSync(sbProfile) ? 'PASS' : 'FAIL',
    detail: hasSandboxExec ? `Available (${sbProfile})` : '/usr/bin/sandbox-exec missing',
  });

  // 6. SQLite WAL & quick_check + Audit Hash Chain
  try {
    const db = openHubDatabase(paths.dbPath);
    runMigrations(db);
    const walMode = db.pragma('journal_mode', { simple: true });
    const qc = db.pragma('quick_check', { simple: true });
    const auditChain = new AuditLogDao(db).verifyChain();
    db.close();

    results.push({
      name: 'SQLite WAL & Integrity',
      status: walMode === 'wal' && qc === 'ok' ? 'PASS' : 'FAIL',
      detail: `journal_mode=${String(walMode)}, quick_check=${String(qc)}`,
    });
    results.push({
      name: 'Audit Log Hash Chain',
      status: auditChain.ok ? 'PASS' : 'FAIL',
      detail: auditChain.ok
        ? `Verified (${auditChain.checked} entries)`
        : `Broken at id=${auditChain.brokenAtId}`,
    });
  } catch (err) {
    results.push({
      name: 'SQLite WAL & Integrity',
      status: 'FAIL',
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // 7. Keychain accessibility (Phase 1 minimum: at least one LLM key + dingtalk secret)
  const kc = new KeychainStore(options.keychainBackend);
  const hasOpenAi = kc.getMaskedMetadata('openai.api_key').configured;
  const hasGemini = kc.getMaskedMetadata('gemini.api_key').configured;
  const hasDingTalk = kc.getMaskedMetadata('dingtalk.client_secret').configured;
  const hasModel = hasOpenAi || hasGemini;
  results.push({
    name: 'Keychain Phase 1 Credentials',
    status: hasModel && hasDingTalk ? 'PASS' : 'WARN',
    detail: `openai=${hasOpenAi ? 'ok' : 'missing'}, gemini=${hasGemini ? 'ok' : 'missing'}, dingtalk=${hasDingTalk ? 'ok' : 'missing'}`,
    ...(!hasModel || !hasDingTalk
      ? { fixHint: '通过 Web 后台或 security add-generic-password 写入 com.agent-hub.secrets' }
      : {}),
  });

  return results;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const checks = runDoctorChecks();
  let failed = 0;
  console.log('\n=== MsAiPowerStation `hub doctor` ===\n');
  for (const c of checks) {
    const icon = c.status === 'PASS' ? '✅' : c.status === 'WARN' ? '⚠️' : '❌';
    console.log(`${icon} [${c.status}] ${c.name}: ${c.detail}`);
    if (c.fixHint) console.log(`   ↳ 修复建议: ${c.fixHint}`);
    if (c.status === 'FAIL') failed += 1;
  }
  console.log('');
  process.exit(failed > 0 ? 1 : 0);
}
