import fs from 'node:fs';
import path from 'node:path';
import type { PolicyConfig } from '@powerstation/shared';
import { expandTilde } from '../storage/paths.js';

export type PolicyDecisionTier = 'TIER_0_ALLOW' | 'TIER_1_APPROVAL' | 'TIER_2_DENY';

export interface PolicyEvaluation {
  tier: PolicyDecisionTier;
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  ruleId: string;
  reason: string;
  injectIgnoreScripts?: boolean;
}

/**
 * 解析物理真实路径（FR-SEC-02）：
 * - 展开 ~ 与相对路径
 * - 向上查找最近存在的父目录并调用 fs.realpathSync，彻底封堵 ../ 与 Symlink 逃逸
 */
export function resolveSafeRealpath(targetPath: string, cwd?: string): string {
  const expanded = expandTilde(targetPath);
  const abs = cwd ? path.resolve(cwd, expanded) : path.resolve(expanded);

  try {
    const lstat = fs.lstatSync(abs);
    if (lstat.isSymbolicLink()) {
      try {
        return fs.realpathSync(abs);
      } catch {
        // Target may be unreadable/non-existent (e.g. ~/.ssh/id_ed25519 under sandbox)
        const linkTarget = fs.readlinkSync(abs);
        return path.resolve(path.dirname(abs), linkTarget);
      }
    }
    return fs.realpathSync(abs);
  } catch {
    // Walk up to nearest existing parent
  }

  const tailSegments: string[] = [];
  let cursor = abs;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tailSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
  let realBase = cursor;
  try {
    if (fs.existsSync(cursor)) realBase = fs.realpathSync(cursor);
  } catch {
    // keep cursor as-is
  }
  return path.join(realBase, ...tailSegments);
}

function globToRegex(pattern: string): RegExp {
  const expanded = expandTilde(pattern);
  const escaped = expanded
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '___DOUBLE_STAR___')
    .replace(/\*/g, '[^/]*')
    .replace(/___DOUBLE_STAR___/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function matchesAnyPattern(realPath: string, patterns: readonly string[]): string | null {
  for (const pat of patterns) {
    // Also check realpath of pattern prefix when ~/... resolves through /var -> /private/var
    const expanded = expandTilde(pat);
    if (globToRegex(expanded).test(realPath)) return pat;
    if (pat.startsWith('**/')) {
      const suffix = pat.slice(3);
      if (globToRegex(`**/${suffix}`).test(realPath)) return pat;
    }
  }
  return null;
}

/**
 * 纯 JS 轻解析 Shell 命令（ARCH-SEC-03 / FS-005，零 tree-sitter-bash C++ 依赖）
 */
export interface ParsedShellSegment {
  bin: string;
  args: string[];
  raw: string;
}

export function parseShellCommandLightweight(command: string): {
  hasSubshellOrEval: boolean;
  hasRedirection: boolean;
  segments: ParsedShellSegment[];
} {
  const hasSubshellOrEval =
    /\$\(/.test(command) ||
    /`/.test(command) ||
    /\b(?:eval|source)\b/.test(command) ||
    /\b(?:bash|sh|zsh)\s+-c\b/.test(command);

  const hasRedirection = /(?:^|[^0-9&])(?:>>?|<<?)/.test(command);

  const rawSegments = command
    .split(/(?:&&|\|\||;|\|)/)
    .map((s) => s.trim())
    .filter(Boolean);

  const segments: ParsedShellSegment[] = rawSegments.map((raw) => {
    const tokens = raw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
    const cleaned = tokens.map((t) => t.replace(/^["']|["']$/g, ''));
    const bin = path.basename(cleaned[0] ?? '');
    return {
      bin,
      args: cleaned.slice(1),
      raw,
    };
  });

  return { hasSubshellOrEval, hasRedirection, segments };
}

const PACKAGE_INSTALL_BINS = new Set(['pnpm', 'npm', 'bun', 'yarn', 'uv', 'pip', 'pip3']);
const PACKAGE_INSTALL_SUBS = new Set(['add', 'install', 'i']);

/**
 * 三级 PolicyGuard（FR-SEC-02）：
 * - Deny-Overrides: Tier 2 > Tier 1 > Tier 0
 * - Fail-Closed: 未命中显式白名单一律 Tier 1
 * - Skill risk_override 只允许收紧，严禁降权
 */
export class PolicyGuard {
  private policy: PolicyConfig;

  constructor(policy: PolicyConfig) {
    this.policy = policy;
  }

  updatePolicy(next: PolicyConfig): void {
    this.policy = next;
  }

  evaluateReadFile(targetPath: string, opts?: { cwd?: string; tainted?: boolean }): PolicyEvaluation {
    const real = resolveSafeRealpath(targetPath, opts?.cwd);
    const denied = matchesAnyPattern(real, this.policy.paths.denied_read);
    if (denied) {
      return {
        tier: 'TIER_2_DENY',
        riskLevel: 'CRITICAL',
        ruleId: `paths.denied_read:${denied}`,
        reason: `Access to "${real}" is forbidden by denied_read rule "${denied}"`,
      };
    }
    return {
      tier: 'TIER_0_ALLOW',
      riskLevel: 'LOW',
      ruleId: 'paths.allowed_read',
      reason: 'Read-only file access allowed',
    };
  }

  evaluateWriteFile(
    targetPath: string,
    opts?: { cwd?: string; writableRoot?: string; worktreeWriteTier?: 0 | 1 | 2 },
  ): PolicyEvaluation {
    const real = resolveSafeRealpath(targetPath, opts?.cwd);
    const denied = matchesAnyPattern(real, this.policy.paths.denied_write);
    if (denied) {
      return {
        tier: 'TIER_2_DENY',
        riskLevel: 'CRITICAL',
        ruleId: `paths.denied_write:${denied}`,
        reason: `Write to "${real}" is forbidden by denied_write rule "${denied}"`,
      };
    }

    if (opts?.writableRoot) {
      const realRoot = resolveSafeRealpath(opts.writableRoot);
      if (real === realRoot || real.startsWith(realRoot + path.sep)) {
        const tierNum = opts.worktreeWriteTier ?? 0;
        if (tierNum === 2) {
          return {
            tier: 'TIER_2_DENY',
            riskLevel: 'CRITICAL',
            ruleId: 'project.worktree_write_tier:2',
            reason: 'Project policy denies writes in this worktree',
          };
        }
        if (tierNum === 1) {
          return {
            tier: 'TIER_1_APPROVAL',
            riskLevel: 'HIGH',
            ruleId: 'project.worktree_write_tier:1',
            reason: 'Project policy requires Tier 1 approval for worktree writes',
          };
        }
        return {
          tier: 'TIER_0_ALLOW',
          riskLevel: 'LOW',
          ruleId: 'paths.worktree_scoped_write',
          reason: 'Write inside isolated writable directory',
        };
      }
    }

    return {
      tier: 'TIER_1_APPROVAL',
      riskLevel: 'HIGH',
      ruleId: 'paths.default_write_approval',
      reason: `Write outside isolated worktree requires Tier 1 approval: ${real}`,
    };
  }

  evaluateShellCommand(
    command: string,
    opts?: { cwd?: string; tainted?: boolean; skillRiskOverride?: 'tier0' | 'tier1' | 'tier2' },
  ): PolicyEvaluation {
    // 1. Check Tier 2 regex patterns first (Deny-Overrides)
    for (const pat of this.policy.shell.tier2_patterns) {
      if (new RegExp(pat, 'i').test(command)) {
        return {
          tier: 'TIER_2_DENY',
          riskLevel: 'CRITICAL',
          ruleId: `shell.tier2_pattern:${pat}`,
          reason: `Command matched Tier 2 forbidden pattern "${pat}"`,
        };
      }
    }

    const parsed = parseShellCommandLightweight(command);
    if (parsed.segments.length === 0) {
      return {
        tier: 'TIER_1_APPROVAL',
        riskLevel: 'MEDIUM',
        ruleId: 'shell.empty_fail_closed',
        reason: 'Empty or unparseable shell command (Fail-Closed)',
      };
    }

    // 2. Check every segment for Tier 2 bins or denied_read path arguments
    for (const seg of parsed.segments) {
      if (this.policy.shell.tier2_commands.includes(seg.bin)) {
        return {
          tier: 'TIER_2_DENY',
          riskLevel: 'CRITICAL',
          ruleId: `shell.tier2_command:${seg.bin}`,
          reason: `Command "${seg.bin}" is permanently blocked (Tier 2)`,
        };
      }

      // Check git Tier 2 blocked subcommands
      if (seg.bin === 'git') {
        const joined = seg.args.join(' ');
        for (const blocked of this.policy.git.tier2_blocked) {
          if (joined.includes(blocked) || (blocked === 'push --force' && /\bpush\b.*(?:-f|--force)/.test(joined))) {
            return {
              tier: 'TIER_2_DENY',
              riskLevel: 'CRITICAL',
              ruleId: `git.tier2_blocked:${blocked}`,
              reason: `Git command matched Tier 2 blocked rule "${blocked}"`,
            };
          }
        }
      }

      // Check path-like args against denied_read
      for (const arg of seg.args) {
        if (arg.startsWith('-')) continue;
        if (arg.includes('/') || arg.startsWith('~') || arg.startsWith('.env')) {
          const real = resolveSafeRealpath(arg, opts?.cwd);
          const denied = matchesAnyPattern(real, this.policy.paths.denied_read);
          if (denied) {
            return {
              tier: 'TIER_2_DENY',
              riskLevel: 'CRITICAL',
              ruleId: `shell.denied_path_arg:${denied}`,
              reason: `Shell argument "${arg}" resolves to forbidden path "${real}"`,
            };
          }
        }
      }
    }

    // 3. Detect package install commands -> Tier 1 + --ignore-scripts (FR-SEC-06)
    const isPkgInstall = parsed.segments.some(
      (seg) => PACKAGE_INSTALL_BINS.has(seg.bin) && seg.args.some((a) => PACKAGE_INSTALL_SUBS.has(a)),
    );
    if (isPkgInstall) {
      return {
        tier: 'TIER_1_APPROVAL',
        riskLevel: 'HIGH',
        ruleId: 'shell.package_install_supply_chain',
        reason: 'Package installation requires Tier 1 approval and enforces --ignore-scripts',
        injectIgnoreScripts: true,
      };
    }

    // 4. Subshell substitution / eval / redirection -> Fail-Closed Tier 1
    if (parsed.hasSubshellOrEval || parsed.hasRedirection) {
      return {
        tier: 'TIER_1_APPROVAL',
        riskLevel: 'HIGH',
        ruleId: parsed.hasSubshellOrEval ? 'shell.subshell_or_eval' : 'shell.redirection',
        reason: 'Subshell substitution, eval, or file redirection requires Tier 1 approval',
      };
    }

    // 5. Phase 1 strict Tier 0: ALL segments must match tier0_commands whitelist
    const allTier0 = parsed.segments.every((seg) =>
      this.policy.shell.tier0_commands.some((rule) => {
        if (rule.bin !== seg.bin) return false;
        if (rule.args_deny?.some((d) => seg.args.includes(d))) return false;
        if (rule.args_allow_prefix && rule.args_allow_prefix.length > 0) {
          const firstArg = seg.args[0] ?? '';
          return rule.args_allow_prefix.includes(firstArg);
        }
        return true;
      }),
    );

    let result: PolicyEvaluation = allTier0
      ? {
          tier: 'TIER_0_ALLOW',
          riskLevel: 'LOW',
          ruleId: 'shell.tier0_whitelist',
          reason: 'All command segments match Tier 0 read-only whitelist',
        }
      : {
          tier: 'TIER_1_APPROVAL',
          riskLevel: 'HIGH',
          ruleId: 'shell.default_fail_closed',
          reason: 'Command not in Tier 0 read-only whitelist (Fail-Closed)',
        };

    // 6. Taint escalation & Skill risk_override (tighten ONLY, never relax)
    if (opts?.tainted && this.policy.approval.taint_escalation && result.tier === 'TIER_0_ALLOW') {
      result = {
        tier: 'TIER_1_APPROVAL',
        riskLevel: 'MEDIUM',
        ruleId: 'approval.taint_escalation',
        reason: 'Untrusted payload taint escalated Tier 0 shell command to Tier 1',
      };
    }

    if (opts?.skillRiskOverride === 'tier2') {
      return { ...result, tier: 'TIER_2_DENY', riskLevel: 'CRITICAL', ruleId: 'skill.risk_override:tier2' };
    }
    if (opts?.skillRiskOverride === 'tier1' && result.tier === 'TIER_0_ALLOW') {
      return { ...result, tier: 'TIER_1_APPROVAL', riskLevel: 'MEDIUM', ruleId: 'skill.risk_override:tier1' };
    }

    return result;
  }
}
