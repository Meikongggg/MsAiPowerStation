import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHARED_VERSION } from '@powerstation/shared';
import { AgentLoop, TaskManager } from './agent/index.js';
import { openHubDatabase, runMigrations, type SqliteDb } from './db/index.js';
import { PowerKernel } from './kernel/index.js';
import { HubModelGateway } from './model/gateway.js';
import {
  DingTalkChannelModule,
  parseFallbackApprovalReply,
  parseSlashCommand,
} from './modules/channel-dingtalk/index.js';
import { GeminiApiModule } from './modules/model-gemini-api/index.js';
import { OpenAiApiModule } from './modules/model-openai-api/index.js';
import { ToolsCoreModule } from './modules/tools-core/index.js';
import {
  ApprovalService,
  AuditLogService,
  ensureSeatbeltProfile,
  PolicyGuard,
  SecretRedactor,
} from './security/index.js';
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
}

export interface RunningPowerStation {
  kernel: PowerKernel;
  db: SqliteDb;
  logger: HubLogger;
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
  ensureSeatbeltProfile(paths.sandboxDir);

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
  const openAiModule = new OpenAiApiModule(
    options.openAiFetch ? { fetchFn: options.openAiFetch } : {},
  );
  const geminiModule = new GeminiApiModule(
    options.geminiFetch ? { fetchFn: options.geminiFetch } : {},
  );
  const toolsCoreModule = new ToolsCoreModule(
    options.allowDirectShellInTest ? { allowDirectShellInTest: true } : {},
  );

  kernel.registerModule(dingTalkModule);
  kernel.registerModule(openAiModule);
  kernel.registerModule(geminiModule);
  kernel.registerModule(toolsCoreModule);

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

  const modelGateway = new HubModelGateway(kernel.ctx);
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
    const { promise } = taskManager.startTask({
      sessionId: routed.sessionId,
      userText: routed.cleanedText,
      triggerSource: 'dingtalk_chat',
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
    bootstrapUrl = `http://127.0.0.1:${hubCfg.runtime.admin_port}/auth/bootstrap?token=${adminSrv.auth.bootstrapToken}`;
    logger.info('server', `Admin Console listening on http://127.0.0.1:${hubCfg.runtime.admin_port}`);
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
      console.log('\n⚡ MsAiPowerStation started');
      if (station.bootstrapUrl) {
        console.log(`   Admin Console (one-time login): ${station.bootstrapUrl}`);
      }
      console.log(`   Log file: ${station.logFilePath}\n`);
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
