import {
  HubError,
  type ModelsConfig,
  type PolicyConfig,
  type ProjectConfig,
} from '@powerstation/shared';

const DEFAULT_UNION_ARRAY_KEYS = new Set([
  'denied_read',
  'denied_write',
  'tier2_commands',
  'blocked_domains',
  'protected_branches',
]);

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/**
 * CFG-001 确定性深度合并：
 * - Plain Object 递归合并
 * - Primitive 高优先级覆盖低优先级（undefined 不覆盖）
 * - Array 默认整体替换，但安全黑名单字段强制并集追加（Union Append）
 */
export function deepMergeConfig<T extends Record<string, unknown>>(
  base: T,
  override: Record<string, unknown> | undefined,
  unionArrayKeys: ReadonlySet<string> = DEFAULT_UNION_ARRAY_KEYS,
): T {
  if (!override) return structuredClone(base);
  const result: Record<string, unknown> = structuredClone(base);

  for (const [key, overrideVal] of Object.entries(override)) {
    if (overrideVal === undefined) continue;
    const baseVal = result[key];

    if (Array.isArray(overrideVal)) {
      if (unionArrayKeys.has(key) && Array.isArray(baseVal)) {
        const merged = [...baseVal];
        for (const item of overrideVal) {
          if (!merged.some((existing) => JSON.stringify(existing) === JSON.stringify(item))) {
            merged.push(structuredClone(item));
          }
        }
        result[key] = merged;
      } else {
        result[key] = structuredClone(overrideVal);
      }
    } else if (isPlainObject(overrideVal) && isPlainObject(baseVal)) {
      result[key] = deepMergeConfig(baseVal, overrideVal, unionArrayKeys);
    } else {
      result[key] = structuredClone(overrideVal);
    }
  }

  return result as T;
}

export interface EffectiveProjectSecurity {
  policy: PolicyConfig;
  worktreeWriteTier: 0 | 1 | 2;
  allowPlaywrightWrite: boolean;
  perTaskBudgetLimitUsd: number;
}

/**
 * CFG-001 & FS-004「只收紧不放宽（Monotonic Tightening）」强制合并校验器：
 * 项目级覆盖仅允许收紧安全等级、缩短审批超时、降低预算上限、并集追加禁读/禁写路径与审批命令。
 */
export function mergeProjectWithMonotonicTightening(params: {
  globalPolicy: PolicyConfig;
  globalModels: ModelsConfig;
  globalWorktreeWriteTier?: 0 | 1 | 2;
  globalAllowPlaywrightWrite?: boolean;
  project: ProjectConfig;
}): EffectiveProjectSecurity {
  const {
    globalPolicy,
    globalModels,
    globalWorktreeWriteTier = 0,
    globalAllowPlaywrightWrite = true,
    project,
  } = params;

  const secOverride = project.security_override;
  let effectiveWorktreeWriteTier: 0 | 1 | 2 = globalWorktreeWriteTier;
  let effectiveTimeout = globalPolicy.approval.timeout_seconds;
  let effectiveAllowPlaywrightWrite = globalAllowPlaywrightWrite;
  let effectiveBudget = globalModels.budget.per_task_limit_usd;

  if (secOverride?.worktree_write_tier !== undefined) {
    if (secOverride.worktree_write_tier < globalWorktreeWriteTier) {
      throw new HubError(
        'SEC_POLICY_DENIED_TIER2',
        `Monotonic tightening violation in project "${project.repo_id}": worktree_write_tier (${secOverride.worktree_write_tier}) cannot relax global tier (${globalWorktreeWriteTier}).`,
        422,
      );
    }
    effectiveWorktreeWriteTier = secOverride.worktree_write_tier;
  }

  if (secOverride?.approval_timeout_seconds !== undefined) {
    if (secOverride.approval_timeout_seconds > globalPolicy.approval.timeout_seconds) {
      throw new HubError(
        'SEC_POLICY_DENIED_TIER2',
        `Monotonic tightening violation in project "${project.repo_id}": approval_timeout_seconds (${secOverride.approval_timeout_seconds}s) cannot exceed global limit (${globalPolicy.approval.timeout_seconds}s).`,
        422,
      );
    }
    effectiveTimeout = secOverride.approval_timeout_seconds;
  }

  if (secOverride?.allow_playwright_write !== undefined) {
    if (!globalAllowPlaywrightWrite && secOverride.allow_playwright_write) {
      throw new HubError(
        'SEC_POLICY_DENIED_TIER2',
        `Monotonic tightening violation in project "${project.repo_id}": cannot enable playwright write when disabled globally.`,
        422,
      );
    }
    effectiveAllowPlaywrightWrite = secOverride.allow_playwright_write;
  }

  if (project.model?.per_task_budget_limit_usd !== undefined) {
    if (project.model.per_task_budget_limit_usd > globalModels.budget.per_task_limit_usd) {
      throw new HubError(
        'CFG_VALIDATION_FAILED',
        `Monotonic tightening violation in project "${project.repo_id}": per_task_budget_limit_usd ($${project.model.per_task_budget_limit_usd}) cannot exceed global limit ($${globalModels.budget.per_task_limit_usd}).`,
        422,
      );
    }
    effectiveBudget = project.model.per_task_budget_limit_usd;
  }

  const extraTier1Cmds = (secOverride?.extra_approval_commands ?? []).map((cmd) => {
    const parts = cmd.trim().split(/\s+/);
    const bin = parts[0] ?? cmd.trim();
    const rest = parts.slice(1).join(' ');
    return rest ? { bin, args_allow_prefix: [rest] } : { bin };
  });

  const mergedPolicy: PolicyConfig = {
    ...structuredClone(globalPolicy),
    approval: {
      ...globalPolicy.approval,
      timeout_seconds: effectiveTimeout,
    },
    paths: {
      ...globalPolicy.paths,
      denied_read: Array.from(
        new Set([...globalPolicy.paths.denied_read, ...(secOverride?.extra_denied_read ?? [])]),
      ),
      denied_write: Array.from(
        new Set([...globalPolicy.paths.denied_write, ...(secOverride?.extra_denied_write ?? [])]),
      ),
    },
    shell: {
      ...globalPolicy.shell,
      tier1_commands: [...globalPolicy.shell.tier1_commands, ...extraTier1Cmds],
    },
  };

  return {
    policy: mergedPolicy,
    worktreeWriteTier: effectiveWorktreeWriteTier,
    allowPlaywrightWrite: effectiveAllowPlaywrightWrite,
    perTaskBudgetLimitUsd: effectiveBudget,
  };
}

/** 四层配置合并：Defaults -> Global -> Project -> Runtime */
export function resolveFourLayerConfig<T extends Record<string, unknown>>(layers: {
  defaults: T;
  global?: Record<string, unknown>;
  project?: Record<string, unknown>;
  runtime?: Record<string, unknown>;
}): T {
  let acc = deepMergeConfig(layers.defaults, layers.global);
  acc = deepMergeConfig(acc, layers.project);
  acc = deepMergeConfig(acc, layers.runtime);
  return acc;
}
