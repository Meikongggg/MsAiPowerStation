import { z } from 'zod';
import { ModelTierSchema } from './model.js';

/** ~/.agent-hub/hub.yaml Schema（对齐 sdd/01 FS-004） */
export const HubModuleToggleSchema = z.object({
  enabled: z.boolean().default(true),
  config_ref: z.string().optional(),
  options: z.record(z.string(), z.unknown()).optional(),
});

export const HubConfigSchema = z.object({
  version: z.string().default('1.0'),
  runtime: z
    .object({
      admin_host: z.literal('127.0.0.1').default('127.0.0.1'),
      admin_port: z.number().int().min(1024).max(65535).default(4789),
      webhook_host: z.literal('127.0.0.1').default('127.0.0.1'),
      webhook_port: z.number().int().min(1024).max(65535).default(4790),
      log_level: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),
    })
    .default({}),
  owner_identities: z
    .object({
      dingtalk: z.array(z.string().min(1)).default([]),
      feishu: z.array(z.string().min(1)).default([]),
      wecom: z.array(z.string().min(1)).default([]),
    })
    .default({}),
  channels: z
    .object({
      default_notify: z.enum(['dingtalk', 'feishu', 'wecom']).default('dingtalk'),
      p0_broadcast: z.array(z.enum(['dingtalk', 'feishu', 'wecom'])).default(['dingtalk']),
    })
    .default({}),
  modules: z.record(z.string(), HubModuleToggleSchema).default({}),
  security: z
    .object({
      seatbelt_enforced: z.literal(true).default(true),
      redactor_enabled: z.literal(true).default(true),
      config_git_snapshot: z.boolean().default(true),
    })
    .default({}),
});
export type HubConfig = z.infer<typeof HubConfigSchema>;

/** 不可削弱的安全红线路径（FS-002） */
export const REQUIRED_DENIED_READ_PATHS = [
  '~/.ssh/**',
  '~/Library/Keychains/**',
  '~/.agent-hub/hub.yaml',
  '~/.agent-hub/policy.yaml',
  '~/.agent-hub/data/**',
  '~/.agent-hub/backups/**',
  '~/.agent-hub/run/**',
] as const;

export const ShellCommandRuleSchema = z.object({
  bin: z.string().min(1),
  args_allow_prefix: z.array(z.string()).optional(),
  args_deny: z.array(z.string()).optional(),
});

/** ~/.agent-hub/policy.yaml Schema（对齐 sdd/01 FS-002 与 design/security_sandbox.md） */
export const PolicyConfigSchema = z
  .object({
    version: z.string().default('1.0'),
    default_tier: z.union([z.literal(1), z.literal(2)]).default(1),
    approval: z
      .object({
        timeout_seconds: z.number().int().min(60).max(3600).default(1800),
        on_timeout: z.literal('reject').default('reject'),
        taint_escalation: z.boolean().default(true),
      })
      .default({}),
    paths: z
      .object({
        denied_read: z.array(z.string()).default([...REQUIRED_DENIED_READ_PATHS]),
        denied_write: z.array(z.string()).default([
          '/System/**',
          '/Library/**',
          '/usr/**',
          '/bin/**',
          '/sbin/**',
          '/etc/**',
          '~/.ssh/**',
          '~/.agent-hub/hub.yaml',
          '~/.agent-hub/policy.yaml',
          '~/.agent-hub/data/**',
          '~/.agent-hub/backups/**',
          '~/.agent-hub/run/**',
          '~/.agent-hub/sandbox/**',
        ]),
        allowed_read: z.array(z.string()).default([]),
        worktree_scoped_write: z.array(z.string()).default([]),
        approval_write: z.array(z.string()).default([]),
      })
      .default({}),
    shell: z
      .object({
        parser: z.literal('lightweight_js').default('lightweight_js'),
        allow_subshell_substitution: z.boolean().default(false),
        allow_eval_exec: z.boolean().default(false),
        tier0_commands: z.array(ShellCommandRuleSchema).default([]),
        tier1_commands: z.array(ShellCommandRuleSchema).default([]),
        tier2_commands: z.array(z.string()).default([
          'sudo',
          'su',
          'dscl',
          'security',
          'launchctl',
          'diskutil',
          'dd',
          'mkfs',
          'nc',
          'ncat',
          'ssh',
          'scp',
          'sftp',
          'sqlite3',
          'sandbox-exec',
        ]),
        tier2_patterns: z.array(z.string()).default([]),
      })
      .default({}),
    git: z
      .object({
        protected_branches: z.array(z.string()).default(['main', 'master', 'develop', 'release/*']),
        tier0_subcommands: z.array(z.string()).default(['status', 'diff', 'log', 'show', 'branch', 'rev-parse']),
        tier1_subcommands: z.array(z.string()).default(['push', 'fetch', 'pull', 'merge', 'rebase', 'cherry-pick', 'tag', 'stash']),
        tier2_blocked: z.array(z.string()).default(['push --force', 'reset --hard', 'filter-branch', 'config --global', 'config core.hooksPath']),
      })
      .default({}),
    playwright: z
      .object({
        allowed_domains: z.array(z.string()).default([]),
        blocked_domains: z.array(z.string()).default(['127.0.0.1', '169.254.169.254']),
        tier0_actions: z.array(z.string()).default([]),
        tier1_actions: z.array(z.string()).default([]),
        tier2_actions: z.array(z.string()).default(['get_cookies', 'export_storage_state', 'navigate_file_scheme']),
      })
      .default({}),
    mcp: z
      .object({
        default_tier: z.union([z.literal(1), z.literal(2)]).default(1),
        rules: z.record(z.string(), z.union([z.literal(0), z.literal(1), z.literal(2)])).default({}),
      })
      .default({}),
  })
  .superRefine((policy, ctx) => {
    for (const requiredPath of REQUIRED_DENIED_READ_PATHS) {
      if (!policy.paths.denied_read.includes(requiredPath)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['paths', 'denied_read'],
          message: `Hard security redline: denied_read must include "${requiredPath}"`,
        });
      }
    }
    if (policy.playwright.allowed_domains.some((d) => d === '127.0.0.1' || d.includes('127.0.0.1'))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['playwright', 'allowed_domains'],
        message: 'Hard security redline: 127.0.0.1 must never be in playwright.allowed_domains',
      });
    }
  });
export type PolicyConfig = z.infer<typeof PolicyConfigSchema>;

/** ~/.agent-hub/config/projects/<repo_id>.yaml Schema（对齐 sdd/01 FS-004） */
export const ProjectConfigSchema = z.object({
  version: z.string().default('1.0'),
  repo_id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,40}$/),
  name: z.string().min(1),
  local_repo_path: z.string().min(1),
  default_branch: z.string().default('main'),
  github_repo: z.string().optional(),
  teambition_project_id: z.string().optional(),
  module_overrides: z.record(z.string(), z.string()).optional(),
  model: z
    .object({
      default_tier: ModelTierSchema.optional(),
      preferred_cli: z.enum(['codex_cli', 'gemini_cli']).optional(),
      per_task_budget_limit_usd: z.number().positive().optional(),
    })
    .optional(),
  worktree: z
    .object({
      dep_strategy: z.enum(['pnpm_offline', 'uv_venv', 'apfs_clone', 'none']).default('pnpm_offline'),
      copy_files_allowlist: z.array(z.string()).default([]),
    })
    .optional(),
  routing: z
    .object({
      auto_triage_p0_bugs: z.boolean().optional(),
      preferred_merge_mode: z.enum(['pr_only', 'local_merge_allowed']).optional(),
    })
    .optional(),
  security_override: z
    .object({
      worktree_write_tier: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
      approval_timeout_seconds: z.number().int().positive().optional(),
      extra_denied_read: z.array(z.string()).default([]),
      extra_denied_write: z.array(z.string()).default([]),
      extra_approval_commands: z.array(z.string()).default([]),
      allow_playwright_write: z.boolean().optional(),
    })
    .optional(),
});
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

/** ~/.agent-hub/config/models.yaml Schema（FS-002，禁止明文 api_key） */
export const ModelsConfigSchema = z
  .object({
    version: z.string().default('1.0'),
    tiers: z
      .object({
        L0: z.array(z.string()).default([]),
        L1: z.array(z.string()).default(['gemini_api:gemini-3.5-flash-lite', 'openai_api:gpt-6-luna']),
        L2: z
          .array(z.string())
          .default([
            'codex_cli:auto',
            'gemini_cli:auto',
            'gemini_api:gemini-3.8-flash',
            'openai_api:gpt-6.2-sol',
          ]),
        L3: z
          .array(z.string())
          .default([
            'codex_cli:auto',
            'gemini_cli:auto',
            'gemini_api:gemini-4-carbon',
            'openai_api:o3',
          ]),
      })
      .default({}),
    budget: z
      .object({
        daily_soft_limit_usd: z.number().positive().default(4.0),
        daily_hard_limit_usd: z.number().positive().default(5.0),
        per_task_limit_usd: z.number().positive().default(2.0),
      })
      .default({}),
  })
  .strict();
export type ModelsConfig = z.infer<typeof ModelsConfigSchema>;

/** ~/.agent-hub/config/dingtalk.yaml Schema（FS-002，禁止明文 client_secret） */
export const DingTalkConfigSchema = z
  .object({
    version: z.string().default('1.0'),
    corp_id: z.string().default(''),
    app_key: z.string().default(''),
    robot_code: z.string().default(''),
    owner_staff_id: z.string().default(''),
    monitor_group_id: z.string().default(''),
    templates: z
      .object({
        ai_stream_card: z.string().default(''),
        approval_card: z.string().default(''),
        dashboard_card: z.string().default(''),
      })
      .default({}),
  })
  .strict();
export type DingTalkConfig = z.infer<typeof DingTalkConfigSchema>;

/** ~/.agent-hub/config/mcp_servers.json Schema（S1-A 最小权限声明） */
export const McpServerEntrySchema = z.object({
  id: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  allowedPaths: z.array(z.string()),
  allowNetwork: z.boolean().default(false),
  requiredSecrets: z.array(z.string()).default([]),
});

export const McpServersSchema = z.object({
  version: z.string().default('1.0'),
  servers: z.array(McpServerEntrySchema).default([]),
});
export type McpServersConfig = z.infer<typeof McpServersSchema>;
