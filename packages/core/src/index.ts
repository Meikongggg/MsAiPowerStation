import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHARED_VERSION } from '@powerstation/shared';
import { AgentLoop, TaskManager } from './agent/index.js';
import { openHubDatabase, runMigrations, type SqliteDb } from './db/index.js';
import { PowerKernel } from './kernel/index.js';
import { HubModelGateway } from './model/gateway.js';
import { LocalQuotaProbe } from './model/quota-probe.js';
import { parseInlineTierOverride } from './model/router.js';
import {
  buildCostDashboardIntent,
  DingTalkChannelModule,
  parseFallbackApprovalReply,
  parseSlashCommand,
} from './modules/channel-dingtalk/index.js';
import { CodexCliModule } from './modules/model-codex-cli/index.js';
import type { CodexRunOptions, CodexRunResult } from './modules/model-codex-cli/runner.js';
import { GeminiApiModule } from './modules/model-gemini-api/index.js';
import { GeminiCliModule } from './modules/model-gemini-cli/index.js';
import type {
  GeminiCliRunOptions,
  GeminiCliRunResult,
} from './modules/model-gemini-cli/runner.js';
import { OllamaModule } from './modules/model-ollama/index.js';
import { OpenAiApiModule } from './modules/model-openai-api/index.js';
import { SourceGitHubModule } from './modules/source-github/index.js';
import { SourceTeambitionModule } from './modules/source-teambition/index.js';
import { SourceWebhookGenericModule } from './modules/source-webhook-generic/index.js';
import { ToolsCoreModule } from './modules/tools-core/index.js';
import { ToolsPlaywrightModule } from './modules/tools-playwright/index.js';
import { ToolsWorktreeModule } from './modules/tools-worktree/index.js';
import {
  ApprovalService,
  AuditLogService,
  PolicyGuard,
  SecretRedactor,
} from './security/index.js';
import { ensureSeatbeltProfiles } from './security/seatbelt.js';
import { createAdminApp, startAdminServer, startWebhookServer } from './server/index.js';
import { initDefaultConfigs } from './storage/fs-ssot.js';
import { KeychainStore, type KeychainBackend } from './storage/keychain.js';
import { HubLogger } from './storage/logger.js';
import { assertNotRoot } from './storage/paths.js';
import { configureGlobalFetchProxy } from './storage/proxy-bootstrap.js';

export function getCoreVersion(): string {
  return SHARED_VERSION;
}

export interface BootstrapOptions {
  hubHome?: string;
  keychainBackend?: KeychainBackend;
  disableLiveDingTalkStream?: boolean;
  allowDirectShellInTest?: boolean;
  startHttpServers?: boolean;
  webDistDir?: string;
  openAiFetch?: typeof fetch;
  geminiFetch?: typeof fetch;
  dingTalkFetch?: typeof fetch;
  ollamaFetch?: typeof fetch;
  codexRunProcess?: (opts: CodexRunOptions) => Promise<CodexRunResult>;
  geminiCliRunProcess?: (opts: GeminiCliRunOptions) => Promise<GeminiCliRunResult>;
}

export interface RunningPowerStation {
  kernel: PowerKernel;
  db: SqliteDb;
  logger: HubLogger;
  modelGateway: HubModelGateway;
  taskManager: TaskManager;
  approvalService: ApprovalService;
  policyGuard: PolicyGuard;
  redactor: SecretRedactor;
  adminApp: ReturnType<typeof createAdminApp>;
  dingTalkModule: DingTalkChannelModule;
  bootstrapUrl?: string;
  logFilePath: string;
  shutdown: (reason?: string) => Promise<void>;
}

/**
 * T1.15 MsAiPowerStation 主入口组装器：
 * S1-A Never Root -> SSOT 初始化 -> SQLite WAL + 迁移 -> PowerKernel DAG 拓扑启动 -> 双端口服务
 */
export async function bootstrapPowerStation(
  options: BootstrapOptions = {},
): Promise<RunningPowerStation> {
  assertNotRoot();

  const paths = initDefaultConfigs(options.hubHome);
  ensureSeatbeltProfiles(paths.sandboxDir);

  const db = openHubDatabase(paths.dbPath);
  runMigrations(db);

  const keychain = new KeychainStore(options.keychainBackend);
  const redactor = new SecretRedactor(() => keychain.getLoadedSecretValues());
  const logger = new HubLogger({
    baseLevel: 'info',
    logFilePath: paths.hubLogPath,
    redactStr: (s) => redactor.redactText(s).redacted,
  });

  if (options.startHttpServers !== false) {
    const proxyCfg = configureGlobalFetchProxy();
    if (proxyCfg.source !== 'none') {
      logger.info('network', 'Configured global fetch proxy', {
        source: proxyCfg.source,
        httpsProxy: proxyCfg.httpsProxy,
        httpProxy: proxyCfg.httpProxy,
        noProxy: proxyCfg.noProxy,
      });
    }
  }

  const kernel = new PowerKernel({ paths, db, keychain, logger });
  kernel.ctx.flightRecorder.setRedactor((s) => redactor.redactText(s).redacted);

  const dingTalkModule = new DingTalkChannelModule({
    ...(options.disableLiveDingTalkStream ? { disableLiveStream: true } : {}),
    ...(options.dingTalkFetch ? { fetchFn: options.dingTalkFetch } : {}),
  });
  const codexCliModule = new CodexCliModule(
    options.codexRunProcess ? { runProcess: options.codexRunProcess } : {},
  );
  const geminiCliModule = new GeminiCliModule(
    options.geminiCliRunProcess ? { runProcess: options.geminiCliRunProcess } : {},
  );
  const openAiModule = new OpenAiApiModule(
    options.openAiFetch ? { fetchFn: options.openAiFetch } : {},
  );
  const geminiModule = new GeminiApiModule(
    options.geminiFetch ? { fetchFn: options.geminiFetch } : {},
  );
  const ollamaModule = new OllamaModule(
    options.ollamaFetch ? { fetchFn: options.ollamaFetch } : {},
  );
  const toolsCoreModule = new ToolsCoreModule(
    options.allowDirectShellInTest ? { allowDirectShellInTest: true } : {},
  );
  const toolsWorktreeModule = new ToolsWorktreeModule();
  const sourceWebhookGenericModule = new SourceWebhookGenericModule();
  const sourceGitHubModule = new SourceGitHubModule();
  const sourceTeambitionModule = new SourceTeambitionModule();
  const toolsPlaywrightModule = new ToolsPlaywrightModule();

  kernel.registerModule(dingTalkModule);
  kernel.registerModule(codexCliModule);
  kernel.registerModule(geminiCliModule);
  kernel.registerModule(openAiModule);
  kernel.registerModule(geminiModule);
  kernel.registerModule(ollamaModule);
  kernel.registerModule(toolsCoreModule);
  kernel.registerModule(toolsWorktreeModule);
  kernel.registerModule(sourceWebhookGenericModule);
  kernel.registerModule(sourceGitHubModule);
  kernel.registerModule(sourceTeambitionModule);
  kernel.registerModule(toolsPlaywrightModule);

  const bootRes = await kernel.boot({ skipCrashCheck: options.startHttpServers === false });
  logger.info('kernel', 'PowerKernel booted', {
    safeMode: bootRes.safeMode,
    startedModules: bootRes.startedModules,
    interruptedRuns: bootRes.interruptedRuns.length,
  });

  const policyGuard = new PolicyGuard(kernel.ctx.configBus.getPolicyConfig());
  const auditLog = new AuditLogService(kernel.ctx.daos.auditLog, redactor);
  const approvalService = new ApprovalService(kernel.ctx, auditLog);
  approvalService.startWatchdog();

  // Hot-swap PolicyGuard whenever policy.yaml reloads
  kernel.ctx.eventBus.on('config.reloaded', (ev) => {
    if (ev.domain === 'policy' && ev.valid) {
      policyGuard.updatePolicy(kernel.ctx.configBus.getPolicyConfig());
    }
  });

  const modelGateway = new HubModelGateway(
    kernel.ctx,
    options.startHttpServers === false ? undefined : new LocalQuotaProbe(),
  );
  const agentLoop = new AgentLoop({
    ctx: kernel.ctx,
    modelGateway,
    policyGuard,
    approvalService,
    auditLog,
    redactor,
  });
  const taskManager = new TaskManager({
    ctx: kernel.ctx,
    agentLoop,
    approvalService,
    auditLog,
  });

  // Wire DingTalk inbound messages -> Slash commands / Fallback reply approval / AgentLoop
  dingTalkModule.onInboundMessage(async (msg) => {
    // Check Markdown fallback reply approval first
    if (msg.repliedMsgId) {
      const parsedReply = parseFallbackApprovalReply(msg.text);
      if (parsedReply) {
        const pending = kernel.ctx.daos.approvals.list('PENDING', 20);
        const match = pending.find((p) => p.channel_cards_json.includes(msg.repliedMsgId!));
        if (match) {
          await approvalService.decide({
            approvalId: match.approval_id,
            decision: parsedReply.decision,
            source: 'dingtalk',
            operatorId: msg.senderId,
            ...(parsedReply.operatorInstruction
              ? { operatorInstruction: parsedReply.operatorInstruction }
              : {}),
          });
          return;
        }
      }
    }

    const slash = parseSlashCommand(msg.text);
    if (slash) {
      if (slash.command === 'stop') {
        if (slash.target === 'all') taskManager.stopAllTasks();
        else if (typeof slash.target === 'number') {
          const s = kernel.ctx.daos.sessions.getByShortId(slash.target);
          if (s) taskManager.stopTask(s.session_id);
        } else {
          taskManager.stopTask('chat:main');
        }
        return;
      }
      if (slash.command === 'cost') {
        const snapshot = await modelGateway.getQuotaSnapshot();
        const intent = buildCostDashboardIntent(snapshot, slash.period);
        await dingTalkModule.renderDashboard(
          { spaceType: msg.spaceType, spaceId: msg.spaceId },
          intent,
        );
        return;
      }
      if (slash.command === 'model') {
        const targetSid = 'chat:main';
        const nextAlias = slash.alias ?? null;
        kernel.ctx.daos.sessions.upsertSession({
          sessionId: targetSid,
          shortId: null,
          sessionKey: targetSid,
          scopeType: 'global',
          title: 'Main Chat',
        });
        kernel.ctx.daos.sessions.setModelOverride(targetSid, nextAlias);
        await dingTalkModule.renderStreamUpdate(
          { spaceType: msg.spaceType, spaceId: msg.spaceId },
          {
            sessionId: targetSid,
            runId: `cmd_${Date.now()}`,
            shortId: null,
            title: '模型绑定更新',
            statusLabel: '✅ 已切换',
            phase: 'completed',
            contentMarkdown: nextAlias
              ? `已将当前会话模型绑定为 \`${nextAlias}\`（输入 \`/model\` 可恢复默认路由）。`
              : '已清除会话模型覆写，恢复 `models.yaml` 默认双 Pro 路由。',
            traceLines: [],
            isFinal: true,
          },
        );
        return;
      }
      if (slash.command === 'diag' && slash.debugModule) {
        logger.enableModuleDebug(slash.debugModule, slash.debugTtlSec ?? 900);
        return;
      }
      return;
    }

    const routed = dingTalkModule.router?.routeInboundMessage(msg) ?? {
      sessionId: 'chat:main',
      cleanedText: msg.text,
    };
    const inline = parseInlineTierOverride(routed.cleanedText);
    const sessionRow = kernel.ctx.daos.sessions.getById(routed.sessionId);
    const effectiveOverride = inline.overrideAlias ?? sessionRow?.model_override ?? undefined;

    const { promise } = taskManager.startTask({
      sessionId: routed.sessionId,
      userText: inline.cleanedText || routed.cleanedText,
      triggerSource: 'dingtalk_chat',
      ...(effectiveOverride ? { overrideAlias: effectiveOverride } : {}),
    });

    const out = await promise;
    await dingTalkModule.renderStreamUpdate(
      { spaceType: msg.spaceType, spaceId: msg.spaceId },
      {
        sessionId: out.sessionId,
        runId: out.runId,
        shortId: null,
        title: routed.cleanedText.slice(0, 32),
        statusLabel: out.status === 'COMPLETED' ? '✅ 已完成' : '🛑 已中止',
        phase: out.status === 'COMPLETED' ? 'completed' : out.status === 'CANCELLED' ? 'cancelled' : 'failed',
        contentMarkdown: out.finalMarkdown,
        traceLines: [],
        isFinal: true,
      },
    );
  });

  // Wire DingTalk card actions -> TaskManager & ApprovalService
  dingTalkModule.onInboundAction(async (action) => {
    if (action.action === 'approve' || action.action === 'revise' || action.action === 'reject') {
      const hubCfg = kernel.ctx.configBus.getHubConfig();
      const operatorId = hubCfg.owner_identities.dingtalk[0] ?? 'dingtalk_owner';
      await approvalService.decide({
        approvalId: action.approval_id,
        decision: action.action,
        source: 'dingtalk',
        operatorId,
        ...(action.operator_instruction ? { operatorInstruction: action.operator_instruction } : {}),
      });
    } else if (action.action === 'stop_task') {
      taskManager.stopTask(action.run_id);
    } else if (action.action === 'stop_all_tasks') {
      taskManager.stopAllTasks();
    }
  });

  const hubCfg = kernel.ctx.configBus.getHubConfig();
  const defaultWebDist = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../web/dist',
  );
  const webDistDir = options.webDistDir ?? defaultWebDist;

  const adminApp = createAdminApp({
    kernel,
    taskManager,
    approvalService,
    adminPort: hubCfg.runtime.admin_port,
    webDistDir,
  });

  let closeAdminHttp: (() => Promise<void>) | null = null;
  let closeWebhookHttp: (() => Promise<void>) | null = null;
  let bootstrapUrl: string | undefined;

  if (options.startHttpServers !== false) {
    const adminSrv = startAdminServer({
      kernel,
      taskManager,
      approvalService,
      adminPort: hubCfg.runtime.admin_port,
      webDistDir,
    });
    const webhookSrv = startWebhookServer({
      kernel,
      webhookPort: hubCfg.runtime.webhook_port,
    });
    closeAdminHttp = adminSrv.close;
    closeWebhookHttp = webhookSrv.close;
    bootstrapUrl = `http://127.0.0.1:${hubCfg.runtime.admin_port}`;
    logger.info('server', `Admin Console listening on ${bootstrapUrl}`);
  }

  const shutdown = async (reason = 'shutdown') => {
    approvalService.stopWatchdog();
    taskManager.stopAllTasks();
    adminApp.sseBroker.dispose();
    if (closeAdminHttp) await closeAdminHttp();
    if (closeWebhookHttp) await closeWebhookHttp();
    await kernel.shutdown(reason);
    logger.close();
    db.close();
  };

  return {
    kernel,
    db,
    logger,
    modelGateway,
    taskManager,
    approvalService,
    policyGuard,
    redactor,
    adminApp,
    dingTalkModule,
    ...(bootstrapUrl ? { bootstrapUrl } : {}),
    logFilePath: paths.hubLogPath,
    shutdown,
  };
}

const isMainEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainEntry) {
  bootstrapPowerStation()
    .then((station) => {
      console.log('\n⚡ MsAiPowerStation 已启动');
      if (station.bootstrapUrl) {
        console.log(`   控制台地址（本机免鉴权直进）: ${station.bootstrapUrl}`);
        console.log('   开发热更新前端 (pnpm dev)   : http://127.0.0.1:5173');
      }
      console.log(`   运行日志路径                : ${station.logFilePath}\n`);
      const handleSignal = (sig: string) => {
        void station.shutdown(sig).finally(() => process.exit(0));
      };
      process.once('SIGINT', () => handleSignal('SIGINT'));
      process.once('SIGTERM', () => handleSignal('SIGTERM'));
    })
    .catch((err) => {
      console.error('Fatal boot error:', err);
      process.exit(1);
    });
}
