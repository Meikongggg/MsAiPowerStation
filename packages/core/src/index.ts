import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHARED_VERSION } from '@powerstation/shared';
import { AgentLoop, TaskManager } from './agent/index.js';
import { openHubDatabase, runMigrations, type SqliteDb } from './db/index.js';
import { SqliteBackupService } from './db/backup-service.js';
import { PowerKernel } from './kernel/index.js';
import { HubModelGateway } from './model/gateway.js';
import { LocalQuotaProbe } from './model/quota-probe.js';
import { formatQuickDiagSummary } from './observability/diagnostics-bundle.js';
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
import { CronHeartbeatScheduler } from './scheduler/cron-heartbeat.js';
import { CronRuntime } from './scheduler/cron-runtime.js';
import { SkillManager } from './skills/skill-manager.js';
import { SkillEvolutionService } from './skills/evolution-service.js';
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
  const skillManager = new SkillManager(paths.skillsDir, db);
  skillManager.ensureBuiltins();
  const skillEvolutionService = new SkillEvolutionService(kernel, approvalService, skillManager);
  await skillEvolutionService.resumeApproved();
  const cronScheduler = new CronHeartbeatScheduler(db, {
    runner: async (job, opts) => {
      if (opts.dryRun) return { status: 'OK', summary: `[试跑] 将执行：${job.name}` };
      if (job.jobId === 'maintenance:sqlite-backup') {
        const result = new SqliteBackupService().runDailyBackup({ db, dbPath: paths.dbPath, backupsDir: paths.backupsDir });
        return { status: result.ok ? 'OK' : 'ERROR', summary: result.ok ? 'SQLite 每日热备完成' : (result.reason ?? 'SQLite 热备失败') };
      }
      if (job.jobId === 'maintenance:skills-stale') {
        const stale = skillManager.sweepStaleSkills();
        return { status: 'OK', summary: `Skills 过期扫描完成：${stale.length} 项` };
      }
      const sessionId = `cron:${job.jobId}`;
      kernel.ctx.daos.sessions.upsertSession({ sessionId, shortId: null, sessionKey: sessionId, scopeType: 'global', title: job.name });
      const { promise } = taskManager.startTask({ sessionId, userText: job.promptOrCheck, triggerSource: 'cron' });
      const result = await promise;
      return { status: result.status === 'COMPLETED' ? 'OK' : 'ERROR', summary: result.finalMarkdown };
    },
    deliverNotification: async (job, summary) => {
      if (job.jobId.startsWith('maintenance:')) return;
      const owner = kernel.ctx.configBus.getHubConfig().owner_identities.dingtalk[0];
      if (!owner || options.disableLiveDingTalkStream) return;
      await dingTalkModule.renderStreamUpdate({ spaceType: 'dm', spaceId: owner }, {
        sessionId: `cron:${job.jobId}`, runId: `cron_${Date.now()}`, shortId: null,
        title: job.name, statusLabel: '巡检完成', phase: 'completed',
        contentMarkdown: redactor.redactText(summary).redacted, traceLines: [], isFinal: true,
      });
    },
  });
  cronScheduler.loadFromFiles({ cronYamlPath: paths.cronYaml, heartbeatMdPath: paths.heartbeatMd });
  cronScheduler.upsertJob({ jobId: 'maintenance:sqlite-backup', name: 'SQLite 每日热备', jobType: 'cron', cronExpr: '15 2 * * *', promptOrCheck: 'backup', enabled: true });
  cronScheduler.upsertJob({ jobId: 'maintenance:skills-stale', name: 'Skills 过期扫描', jobType: 'cron', cronExpr: '0 3 * * *', promptOrCheck: 'sweep', enabled: true });
  const cronRuntime = new CronRuntime(cronScheduler, db, () => kernel.isKillSwitchActive() || kernel.isSafeMode(), (jobId, error) => {
    logger.error('cron', `Scheduled job ${jobId} failed`, { error: error instanceof Error ? error.message : String(error) });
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
      if ((slash.command === 'diag' || slash.command === 'skill') && !kernel.ctx.configBus.getHubConfig().owner_identities.dingtalk.includes(msg.senderId)) {
        logger.warn('channel-dingtalk', 'Denied privileged slash command from non-owner', { command: slash.command });
        return;
      }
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
      if (slash.command === 'diag') {
        let summary: string;
        if (slash.debugModule) {
          logger.enableModuleDebug(slash.debugModule, slash.debugTtlSec ?? 900);
          summary = `已为模块 \`${slash.debugModule}\` 开启限时调试日志。`;
        } else {
          let runId: string | undefined;
          const target = slash.target;
          if (target && target !== 'last') {
            const shortIdMatch = /^#(\d+)$/.exec(target);
            if (shortIdMatch) {
              const session = kernel.ctx.daos.sessions.getByShortId(Number(shortIdMatch[1]));
              const row = session
                ? (db.prepare('SELECT run_id FROM task_runs WHERE session_id = ? ORDER BY started_at_ms DESC LIMIT 1').get(session.session_id) as { run_id: string } | undefined)
                : undefined;
              if (!row) summary = `未找到会话 ${target} 的执行记录。`;
              else runId = row.run_id;
            } else if (/^[a-zA-Z0-9_-]{1,100}$/.test(target)) {
              runId = target;
            } else {
              summary = '用法：/diag [#会话编号|run_id|last]';
            }
          }
          summary ??= formatQuickDiagSummary({ runsDir: paths.runsDir, db, ...(runId ? { runId } : {}) });
          if (runId && summary === '暂无历史执行记录可供诊断。') summary = `未找到执行记录：${runId}`;
        }
        await dingTalkModule.renderStreamUpdate(
          { spaceType: msg.spaceType, spaceId: msg.spaceId },
          {
            sessionId: 'chat:main', runId: `diag_${Date.now()}`, shortId: null,
            title: '快速诊断', statusLabel: '✅ 已完成', phase: 'completed',
            contentMarkdown: redactor.redactText(summary).redacted,
            traceLines: [], isFinal: true,
          },
        );
        return;
      }
      if (slash.command === 'skill') {
        let content: string;
        if (slash.subcommand === 'list') {
          const skills = skillManager.listSkills();
          content = skills.length ? skills.map((s) => `- \`${s.name}\` · ${s.status} · ${s.description}`).join('\n') : '暂无 Skills。';
        } else if (slash.subcommand === 'create' && slash.args.length >= 2) {
          const [name = '', ...descriptionParts] = slash.args;
          const description = descriptionParts.join(' ').trim();
          const markdown = `---\nname: ${name}\ndescription: ${JSON.stringify(description.slice(0, 300))}\nscope: global\nrisk_tier: tier1\n---\n${description}\n`;
          const result = await skillEvolutionService.propose({ scope: 'global', name, markdown, source: 'dingtalk_chat' });
          content = `已生成 Skill 草案与 Diff，并发起 Tier 1 审批。审批编号：\`${result.approvalId}\`。批准后才会落盘。`;
        } else if (slash.subcommand === 'rollback' && slash.args.length === 2) {
          const [name = '', commitSha = ''] = slash.args;
          const result = await skillEvolutionService.proposeRollback({ scope: 'global', name, commitSha, source: 'dingtalk_chat' });
          content = `已发起 Skill 回滚审批：\`${result.approvalId}\`。`;
        } else {
          content = '用法：/skill list；/skill create <英文名称> <一句话 SOP>；/skill rollback <英文名称> <commit SHA>';
        }
        await dingTalkModule.renderStreamUpdate({ spaceType: msg.spaceType, spaceId: msg.spaceId }, {
          sessionId: 'skills:evolution', runId: `skill_cmd_${Date.now()}`, shortId: null,
          title: 'Skills 工坊', statusLabel: '✅ 已处理', phase: 'completed',
          contentMarkdown: redactor.redactText(content).redacted, traceLines: [], isFinal: true,
        });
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
    skillEvolutionService,
    cronScheduler,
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
      skillEvolutionService,
      cronScheduler,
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
    cronRuntime.start();
  }

  const shutdown = async (reason = 'shutdown') => {
    cronRuntime.stop();
    skillEvolutionService.close();
    approvalService.stopWatchdog();
    taskManager.stopAllTasks();
    await cronRuntime.drain();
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
