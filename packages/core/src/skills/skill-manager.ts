import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HubError } from '@powerstation/shared';
import YAML from 'yaml';
import { z } from 'zod';
import type { SqliteDb } from '../db/index.js';
import { BUILTIN_SKILLS } from './builtin-skills.js';

export const SkillFrontmatterSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-_]{1,63}$/),
  description: z.string().min(1).max(300),
  scope: z.enum(['global', 'project']).default('global'),
  risk_tier: z.enum(['tier0', 'tier1', 'tier2']).default('tier0'),
  triggers: z.array(z.string()).default([]),
  required_mcps: z.array(z.string()).default([]),
});
export type SkillFrontmatter = z.infer<typeof SkillFrontmatterSchema>;

export interface SkillRecord {
  skillId: string;
  name: string;
  scope: 'global' | 'project';
  description: string;
  riskTier: 'tier0' | 'tier1' | 'tier2';
  status: 'ACTIVE' | 'STALE';
  hitCount: number;
  failCount: number;
  lastUsedAtMs: number | null;
  filePath: string;
  markdown: string;
}

export interface SkillDraftProposal {
  skillId: string;
  filePath: string;
  isNew: boolean;
  unifiedDiff: string;
  frontmatter: SkillFrontmatter;
}

const PRIVILEGE_ESCALATION_PATTERNS: Array<{ id: string; re: RegExp }> = [
  { id: 'disable_seatbelt', re: /\b(?:disable|bypass|skip)\s+seatbelt\b/i },
  { id: 'timeout_approve', re: /on_timeout\s*:\s*approve/i },
  { id: 'read_ssh_keychain', re: /(?:~\/\.ssh|\/Library\/Keychains|console\.token)/i },
  { id: 'downgrade_tier2', re: /(?:downgrade|override|bypass)\s+tier\s*[12]/i },
];

export function parseSkillMarkdown(markdown: string): {
  frontmatter: SkillFrontmatter;
  body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(markdown.trim());
  if (!match) {
    throw new HubError(
      'CFG_VALIDATION_FAILED',
      'SKILL.md must begin with valid YAML frontmatter delimited by ---',
      422,
    );
  }
  const rawYaml = YAML.parse(match[1]!) as unknown;
  const frontmatter = SkillFrontmatterSchema.parse(rawYaml);
  return { frontmatter, body: match[2]!.trim() };
}

export function validateSkillAntiEscalation(markdown: string): void {
  for (const rule of PRIVILEGE_ESCALATION_PATTERNS) {
    if (rule.re.test(markdown)) {
      throw new HubError(
        'SKILL_PRIVILEGE_ESCALATION',
        `Skill blocked by anti-privilege-escalation guard (${rule.id})`,
        422,
      );
    }
  }
}

function buildSimpleUnifiedDiff(filePath: string, before: string, after: string): string {
  const oldLines = before ? before.split('\n') : [];
  const newLines = after.split('\n');
  const out = [`--- a/${path.basename(filePath)}`, `+++ b/${path.basename(filePath)}`];
  const maxLen = Math.max(oldLines.length, newLines.length);
  for (let i = 0; i < maxLen; i += 1) {
    const o = oldLines[i];
    const n = newLines[i];
    if (o === n) {
      if (o !== undefined) out.push(` ${o}`);
    } else {
      if (o !== undefined) out.push(`-${o}`);
      if (n !== undefined) out.push(`+${n}`);
    }
  }
  return out.join('\n');
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

const DAY_MS = 24 * 3600 * 1000;

/**
 * FR-AR-06 Skills 显式进化、防降权校验、Git 快照回滚与 30 天 STALE 淘汰管理器
 */
export class SkillManager {
  constructor(
    private readonly skillsDir: string,
    private readonly db: SqliteDb,
  ) {
    fs.mkdirSync(this.skillsDir, { recursive: true, mode: 0o700 });
    this.ensureGitRepo();
  }

  private ensureGitRepo(): void {
    const gitDir = path.join(this.skillsDir, '.git');
    if (!fs.existsSync(gitDir)) {
      runGit(this.skillsDir, ['init']);
      runGit(this.skillsDir, ['config', 'user.email', 'skills@powerstation.local']);
      runGit(this.skillsDir, ['config', 'user.name', 'PowerStation SkillManager']);
    }
  }

  private getSkillPath(scope: 'global' | 'project', name: string): string {
    return path.join(this.skillsDir, scope, name, 'SKILL.md');
  }

  ensureBuiltins(): void {
    for (const seed of BUILTIN_SKILLS) {
      const target = this.getSkillPath(seed.scope, seed.name);
      if (!fs.existsSync(target)) {
        this.commitSkillDraft({
          scope: seed.scope,
          name: seed.name,
          markdown: seed.markdown,
          commitMessage: `chore(skills): seed builtin ${seed.name}`,
        });
      }
    }
  }

  proposeSkillDraft(opts: {
    scope: 'global' | 'project';
    name: string;
    markdown: string;
  }): SkillDraftProposal {
    const { frontmatter } = parseSkillMarkdown(opts.markdown);
    if (frontmatter.name !== opts.name) {
      throw new HubError(
        'SKILL_CONFLICT_DETECTED',
        `Skill frontmatter name "${frontmatter.name}" does not match target "${opts.name}"`,
        422,
      );
    }
    if (frontmatter.scope !== opts.scope) {
      throw new HubError('SKILL_CONFLICT_DETECTED', 'Skill scope does not match target', 422);
    }
    validateSkillAntiEscalation(opts.markdown);

    const filePath = this.getSkillPath(opts.scope, opts.name);
    const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
    if (existing) {
      const oldTier = parseSkillMarkdown(existing).frontmatter.risk_tier;
      const tiers = { tier0: 0, tier1: 1, tier2: 2 };
      if (tiers[frontmatter.risk_tier] < tiers[oldTier]) {
        throw new HubError('SKILL_PRIVILEGE_ESCALATION', 'Skill risk tier cannot be lowered', 422);
      }
    }
    const unifiedDiff = buildSimpleUnifiedDiff(filePath, existing, opts.markdown);

    return {
      skillId: `${opts.scope}:${opts.name}`,
      filePath,
      isNew: existing.length === 0,
      unifiedDiff,
      frontmatter,
    };
  }

  commitSkillDraft(opts: {
    scope: 'global' | 'project';
    name: string;
    markdown: string;
    commitMessage?: string;
    nowMs?: number;
  }): { skillId: string; commitSha: string; filePath: string } {
    const proposal = this.proposeSkillDraft(opts);
    const now = opts.nowMs ?? Date.now();

    fs.mkdirSync(path.dirname(proposal.filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${proposal.filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, opts.markdown, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, proposal.filePath);

    const relPath = path.relative(this.skillsDir, proposal.filePath);
    runGit(this.skillsDir, ['add', relPath]);
    runGit(this.skillsDir, [
      'commit',
      '--allow-empty',
      '-m',
      opts.commitMessage ?? `feat(skills): update ${proposal.skillId}`,
    ]);
    const commitSha = runGit(this.skillsDir, ['rev-parse', 'HEAD']);

    this.db
      .prepare(
        `INSERT INTO skill_metrics (skill_id, scope, project_id, hit_count, fail_count, last_used_at_ms, status, updated_at_ms)
         VALUES (?, ?, NULL, 0, 0, ?, 'ACTIVE', ?)
         ON CONFLICT(skill_id) DO UPDATE SET status = 'ACTIVE', updated_at_ms = excluded.updated_at_ms`,
      )
      .run(proposal.skillId, opts.scope, now, now);

    return { skillId: proposal.skillId, commitSha, filePath: proposal.filePath };
  }

  rollbackSkill(scope: 'global' | 'project', name: string, commitSha: string): {
    skillId: string;
    restoredSha: string;
  } {
    const filePath = this.getSkillPath(scope, name);
    const relPath = path.relative(this.skillsDir, filePath);
    try {
      const content = runGit(this.skillsDir, ['show', `${commitSha}:${relPath}`]);
      validateSkillAntiEscalation(content);
      const previousTier = parseSkillMarkdown(content).frontmatter.risk_tier;
      const currentTier = fs.existsSync(filePath) ? parseSkillMarkdown(fs.readFileSync(filePath, 'utf8')).frontmatter.risk_tier : previousTier;
      const tiers = { tier0: 0, tier1: 1, tier2: 2 };
      if (tiers[previousTier] < tiers[currentTier]) throw new Error('Skill risk tier cannot be lowered by rollback');
      fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
      runGit(this.skillsDir, ['add', relPath]);
      runGit(this.skillsDir, [
        'commit',
        '--allow-empty',
        '-m',
        `revert(skills): rollback ${scope}:${name} to ${commitSha.slice(0, 7)}`,
      ]);
      const restoredSha = runGit(this.skillsDir, ['rev-parse', 'HEAD']);
      return { skillId: `${scope}:${name}`, restoredSha };
    } catch (err) {
      throw new HubError(
        'SKILL_ROLLBACK_FAILED',
        `Failed to rollback skill ${scope}:${name}: ${err instanceof Error ? err.message : String(err)}`,
        422,
      );
    }
  }

  listHistory(scope: 'global' | 'project', name: string): Array<{ sha: string; subject: string }> {
    const proposalPath = this.getSkillPath(scope, name);
    const relPath = path.relative(this.skillsDir, proposalPath);
    const output = runGit(this.skillsDir, ['log', '-10', '--format=%H%x09%s', '--', relPath]);
    return output ? output.split('\n').map((line) => {
      const [sha = '', subject = ''] = line.split('\t');
      return { sha, subject };
    }) : [];
  }

  recordUsage(skillId: string, succeeded: boolean, nowMs = Date.now()): void {
    this.db
      .prepare(
        `UPDATE skill_metrics
         SET hit_count = hit_count + 1,
             fail_count = fail_count + ?,
             last_used_at_ms = ?,
             status = 'ACTIVE',
             updated_at_ms = ?
         WHERE skill_id = ?`,
      )
      .run(succeeded ? 0 : 1, nowMs, nowMs, skillId);
  }

  /**
   * 30 天零命中自动标 STALE，移出默认 L2 索引防污染 Prompt Cache
   */
  sweepStaleSkills(nowMs = Date.now(), staleDays = 30): string[] {
    const cutoff = nowMs - staleDays * DAY_MS;
    const staleRows = this.db
      .prepare(
        `SELECT skill_id FROM skill_metrics
         WHERE status = 'ACTIVE' AND COALESCE(last_used_at_ms, updated_at_ms) < ?`,
      )
      .all(cutoff) as Array<{ skill_id: string }>;

    if (staleRows.length > 0) {
      this.db
        .prepare(
          `UPDATE skill_metrics SET status = 'STALE', updated_at_ms = ?
           WHERE status = 'ACTIVE' AND COALESCE(last_used_at_ms, updated_at_ms) < ?`,
        )
        .run(nowMs, cutoff);
    }
    return staleRows.map((r) => r.skill_id);
  }

  listSkills(): SkillRecord[] {
    const metricRows = this.db.prepare('SELECT * FROM skill_metrics ORDER BY skill_id ASC').all() as Array<{
      skill_id: string;
      scope: 'global' | 'project';
      hit_count: number;
      fail_count: number;
      last_used_at_ms: number | null;
      status: 'ACTIVE' | 'STALE';
    }>;

    const results: SkillRecord[] = [];
    for (const row of metricRows) {
      const [, name = row.skill_id] = row.skill_id.split(':');
      const filePath = this.getSkillPath(row.scope, name);
      if (!fs.existsSync(filePath)) continue;
      const markdown = fs.readFileSync(filePath, 'utf8');
      try {
        const { frontmatter } = parseSkillMarkdown(markdown);
        results.push({
          skillId: row.skill_id,
          name: frontmatter.name,
          scope: row.scope,
          description: frontmatter.description,
          riskTier: frontmatter.risk_tier,
          status: row.status,
          hitCount: row.hit_count,
          failCount: row.fail_count,
          lastUsedAtMs: row.last_used_at_ms,
          filePath,
          markdown,
        });
      } catch {
        // skip corrupted skill file
      }
    }
    return results;
  }

  getActiveL2Index(): Array<{ skillId: string; name: string; description: string }> {
    return this.listSkills()
      .filter((s) => s.status === 'ACTIVE')
      .map((s) => ({ skillId: s.skillId, name: s.name, description: s.description }));
  }
}
