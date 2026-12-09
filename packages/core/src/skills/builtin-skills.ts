export interface BuiltinSkillSeed {
  name: string;
  scope: 'global';
  markdown: string;
}

export const BUILTIN_SKILLS: BuiltinSkillSeed[] = [
  {
    name: 'triage-teambition-bug',
    scope: 'global',
    markdown: `---
name: triage-teambition-bug
description: 排查 Teambition 线上 Bug 任务并输出根因、修复建议与可回填评论草案
scope: global
risk_tier: tier1
triggers:
  - teambition
  - bug
  - 排查故障
required_mcps: []
---

# Teambition Bug 排查标准 SOP

1. 核对任务上下文（所属项目、优先级、复现步骤与堆栈截图）。
2. 在隔离 Worktree 中通过只读工具定位相关代码路径与近期变更。
3. 严禁直接修改主分支或执行未审批写操作。
4. 输出结构化结论：**排查结论 / 根因定位 / 修复建议 / 影响范围**，并附带可复制评论草案。
`,
  },
  {
    name: 'pr-deep-review',
    scope: 'global',
    markdown: `---
name: pr-deep-review
description: 针对 GitHub Pull Request 执行安全边界、类型契约与回归风险深度审查
scope: global
risk_tier: tier0
triggers:
  - pull_request
  - pr review
  - 代码审查
required_mcps: []
---

# Pull Request 深度代码审查 SOP

1. 检查是否违反模块边界（零跨模块直接 import）与 TypeScript 严格模式（零 \`as any\`）。
2. 检查敏感凭据脱敏、路径防逃逸、并发状态机原子性（CAS/锁）与异常处理降级。
3. 检查新增逻辑是否具备覆盖边界条件的自动化单元测试。
4. 按 **严重阻断 / 建议优化 / 亮点确认** 分级输出审查意见。
`,
  },
];
