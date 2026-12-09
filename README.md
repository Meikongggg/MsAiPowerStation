# MsAiPowerStation

运行在本地 macOS 上的个人综合智能体中枢（Personal Agent OS）。

采用 **Node.js 22 + pnpm Monorepo（TypeScript strict）**，以微内核 `PowerKernel` + 可插拔标准 `PowerModule` 组织业务能力，支持钉钉单聊/监控群（预留飞书、企业微信多渠道扩展）与本地 Web 指挥中心（`http://127.0.0.1:4789`）双向联动，结合 SQLite WAL 持久化、macOS Login Keychain 零明文凭据保护、三级 `PolicyGuard` 策略引擎与 macOS Seatbelt 内核级沙箱安全执行。

---

## 核心特性

- **微内核模块化（`PowerKernel`）**：内置 Typed EventBus、ModuleRegistry（五大标准扩展点：`ChannelAdapter` / `EventSourceAdapter` / `ModelProviderAdapter` / `ToolBundle` / `ConsoleExtension`）、ConfigBus（四层配置合并 + 安全只收紧不放宽 + `~/.agent-hub/config/.git` 自动快照与一键回滚）、DAG 拓扑启停、单模块平滑热重启与 5 分钟 3 次崩溃自动 Safe Mode。
- **多渠道与流式交互**：首批内置 `channel-dingtalk`（Stream 长连接保活、P1→P4 四级防串台路由、单卡串行发送队列、450ms 流式合帧、零模板/权限失败自动降级 Markdown + 10 分钟冷却自愈）。
- **多模型网关与成本账本**：内置 `model-openai-api` 与 `model-gemini-api` 原厂流式适配器，支持 429 自动横向 Fallback、Prompt Cache 命中统计与 80%/100% 每日预算警戒（后续阶段扩展双 Pro CLI 订阅池与本地 Ollama L0）。
- **纵深安全边界（S1-A）**：
  - 物理双端口隔离：`127.0.0.1:4789` 仅限本地 Web 后台（默认本地免密直连，严格校验 `Host`/`Origin`/`X-Hub-CSRF` 并拦截公网代理头，亦支持开启 `requireSessionAuth` 一次性 Token 换 `HttpOnly; SameSite=Strict` Cookie 模式）；`127.0.0.1:4790` 仅留作公网回调隔离口。
  - 三级 `PolicyGuard`（Deny-Overrides + Fail-Closed + 纯 JS 轻解析 + Symlink/Realpath 防逃逸）与 SQLite CAS 原子审批状态机（防双击重放与 TOCTOU，30 分钟超时自动安全拒绝）。
  - macOS Seatbelt 离线沙箱（`agent-shell.sb`）+ 最小化 Env Scrubbing + 独立进程组 `kill(-pgid, SIGKILL)` 进程树清剿 + 三层 `SecretRedactor` 脱敏与哈希链安全审计日志。
- **本地 Web 指挥中心**：React 19 + Vite + Tailwind CSS + CodeMirror 6，全中文深色侧栏指挥舱（实时指挥、额度与账单、集成与配置、日志与排障，支持 `⌘K` 命令面板与热更新开发）。

---

## 项目结构

```text
MsAiPowerStation/
├── package.json                  # Workspace 根脚本 (build / typecheck / lint / test / dev)
├── pnpm-workspace.yaml           # Monorepo 工作区定义
├── tsconfig.base.json            # Node 22 + ESM + TypeScript strict 基线
├── eslint.config.mjs             # ESLint 9 边界守卫（禁止跨业务模块直接 import）
├── vitest.config.ts              # 统一单测与 E2E 配置
├── .env.example                  # 非敏感运行配置模板（严禁存放任何密钥）
├── tests/                        # 跨包工程边界测试
└── packages/
    ├── shared/                   # @powerstation/shared：零 IO 纯类型与 Zod 运行时契约
    │   └── src/                  # primitives / webhook / context / model / agent / dingtalk / skills / admin / modularity / observability / config-schemas
    ├── core/                     # @powerstation/core：本地 Mac 微内核与业务主服务
    │   ├── src/
    │   │   ├── index.ts          # 主入口组装器（PowerKernel + 双端口服务 + 优雅停机）
    │   │   ├── storage/          # ~/.agent-hub SSOT、原子写盘+ETag、四层配置合并、config/.git 快照、Keychain、四元组脱敏日志
    │   │   ├── db/               # better-sqlite3 WAL、版本化迁移 (0001_init.sql 20 张表 + FTS5)、核心 DAO
    │   │   ├── kernel/           # PowerKernel、Typed EventBus、ModuleRegistry、ConfigBus、PowerMonitor、FlightRecorder
    │   │   ├── security/         # PolicyGuard、Seatbelt 沙箱、SecretRedactor、CAS ApprovalService、链式审计
    │   │   ├── model/            # HubModelGateway 动态路由与 ModelLedgerService 成本账本
    │   │   ├── agent/            # AgentLoop 主脑状态机与 TaskManager（/stop 与 Kill Switch）
    │   │   ├── server/           # 双端口 Hono HTTP/SSE 服务（4789 Admin + 静态托管 / 4790 Webhook）
    │   │   ├── cli/              # 本地 CLI 排障工具链（hub doctor 体检）
    │   │   └── modules/          # 标准内建 PowerModule（严禁跨目录直接 import）
    │   │       ├── channel-dingtalk/
    │   │       ├── model-openai-api/
    │   │       ├── model-gemini-api/
    │   │       └── tools-core/
    │   └── tests/                # Phase 1 端到端验收测试 (e2e-phase1.test.ts)
    ├── web/                      # @powerstation/web：React 19 本地指挥中心 SPA（构建至 dist/ 由 core 同端口托管）
    │   └── src/
    │       ├── lib/              # 带 CSRF/ETag 的 Admin API Client
    │       ├── hooks/            # 自动重连 SSE Hook (Last-Event-ID)
    │       ├── components/       # AppShell、SchemaForm、YamlCodeEditor、ApprovalPanel、TaskTable、LiveLogTail 等
    │       └── pages/            # LiveOps / Integrations / ModulesAndHistory
    └── cf-edge/                  # @powerstation/cf-edge：Cloudflare Worker + D1 免费边缘缓冲（Phase 3）
```

> 本地运行态数据、配置与 SQLite 数据库统一存放于 `~/.agent-hub/`（权限 `0700`），敏感凭据统一存于 macOS Login Keychain（Service: `com.agent-hub.secrets`），不污染代码仓库。

---

## 快速开始

### 前置环境
- macOS 14+（APFS）
- Node.js `>= 22.0.0`
- pnpm `>= 9.0.0`
- Xcode Command Line Tools（`git`、`/usr/bin/sandbox-exec`）

### 安装与验证

```bash
# 安装工作区依赖
pnpm install

# 全仓构建、类型检查、边界 Lint 与测试
pnpm build
pnpm typecheck
pnpm lint
pnpm test
```

### 本机体检与启动

```bash
# 1. 运行环境与安全边界体检（Node / Never Root / TCC / Seatbelt / SQLite WAL / Keychain）
node packages/core/dist/cli/doctor.js

# 2. 将敏感凭据写入 macOS Keychain（至少配置 1 个大模型 API Key 与钉钉 Secret）
security add-generic-password -U -s "com.agent-hub.secrets" -a "dingtalk.client_secret" -w "<YOUR_SECRET>"
security add-generic-password -U -s "com.agent-hub.secrets" -a "openai.api_key" -w "<YOUR_OPENAI_KEY>"
# 或 security add-generic-password -U -s "com.agent-hub.secrets" -a "gemini.api_key" -w "<YOUR_GEMINI_KEY>"

# 3. 开发模式（全栈热更新，推荐开发调试使用）
# 前端 HMR 访问：http://127.0.0.1:5173（自动代理至 127.0.0.1:4789）
pnpm dev

# 或生产模式启动（浏览器直接访问 http://127.0.0.1:4789，本地免密直连）
node packages/core/dist/index.js

# 4. 可选：安装 macOS LaunchAgent（Aqua 会话，7×24 后台自愈常驻）
bash scripts/launchd/install-launchd.sh
```
