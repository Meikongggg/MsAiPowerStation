import {
  type CanonicalChunk,
  type ModelChannel,
  type ModelGateway,
  type ModelGatewayRequest,
  type ModelTier,
  type QuotaSnapshot,
} from '@powerstation/shared';
import { StickyRoutingCache } from '../context/sticky-router.js';
import type { KernelContext } from '../kernel/power-kernel.js';
import { CliQuotaManager } from './cli-quota-manager.js';
import { ModelLedgerService } from './ledger.js';

interface RouteCandidate {
  channel: ModelChannel;
  modelId: string;
}

function parseCandidate(spec: string): RouteCandidate | null {
  const idx = spec.indexOf(':');
  if (idx <= 0) return null;
  const channel = spec.slice(0, idx) as ModelChannel;
  const modelId = spec.slice(idx + 1);
  if (!modelId) return null;
  return { channel, modelId };
}

function isFreeChannel(channel: ModelChannel): boolean {
  return channel === 'codex_cli' || channel === 'gemini_cli' || channel === 'ollama_local';
}

/**
 * FR-MR-01 / FR-MR-02 / FR-MR-06 统一模型网关：
 * - 经 ModuleRegistry 动态发现已启用的 ModelProviderAdapter（零直接 import 具体模型模块）
 * - 支持双 Pro CLI 订阅优先 + 429 冷却跳过 + Sticky Routing 缓存粘滞
 * - 横向 Fallback 自动记录所有失败候选明细到 hub.log，全失败时汇总透出
 * - 三层预算熔断：LIMIT_100 时阻断付费 L2/L3 API，仍放行 $0 双 Pro CLI 与 L1/L0
 */
export class HubModelGateway implements ModelGateway {
  private readonly ctx: KernelContext;
  private readonly ledger: ModelLedgerService;
  public readonly cliQuota: CliQuotaManager;
  private readonly stickyCache = new StickyRoutingCache();

  constructor(ctx: KernelContext) {
    this.ctx = ctx;
    this.ledger = new ModelLedgerService(ctx.daos.ledger);
    this.cliQuota = new CliQuotaManager(ctx.daos.cliQuota);
  }

  private resolveCandidates(request: ModelGatewayRequest): { tier: ModelTier; candidates: RouteCandidate[] } {
    const modelsCfg = this.ctx.configBus.getModelsConfig();
    const override = request.routingHint.overrideAlias?.trim();

    let tier: ModelTier = request.routingHint.preferredTier ?? 'L2';
    let candidates: RouteCandidate[];

    if (override) {
      if (override === 'L0' || override === 'L1' || override === 'L2' || override === 'L3') {
        tier = override;
        candidates = modelsCfg.tiers[override]
          .map(parseCandidate)
          .filter((c): c is RouteCandidate => c !== null);
      } else {
        const explicit = parseCandidate(override);
        if (explicit) {
          const list: RouteCandidate[] = [explicit];
          if (explicit.channel === 'gemini_cli' && explicit.modelId === 'auto') {
            list.push(
              { channel: 'gemini_api', modelId: 'gemini-3.8-flash' },
              { channel: 'gemini_api', modelId: 'gemini-3.5-flash-lite' },
            );
          } else if (explicit.channel === 'codex_cli' && explicit.modelId === 'auto') {
            list.push({ channel: 'openai_api', modelId: 'gpt-6.2-sol' });
          }
          return { tier, candidates: list };
        }
        candidates = modelsCfg.tiers[tier]
          .map(parseCandidate)
          .filter((c): c is RouteCandidate => c !== null);
      }
    } else {
      candidates = modelsCfg.tiers[tier]
        .map(parseCandidate)
        .filter((c): c is RouteCandidate => c !== null);
    }

    // Sticky routing: promote pinned channel within cache window if present in tier candidates
    const sticky = this.stickyCache.getSticky(request.routingHint.sessionId, tier);
    if (sticky && candidates.length > 1) {
      const idx = candidates.findIndex(
        (c) => c.channel === sticky.channel && c.modelId === sticky.modelId,
      );
      if (idx > 0) {
        const [pinned] = candidates.splice(idx, 1);
        if (pinned) candidates.unshift(pinned);
      }
    }

    // Append L0 Ollama fallback if configured and not already in list
    if (tier !== 'L0' && modelsCfg.tiers.L0.length > 0) {
      const l0Fallback = modelsCfg.tiers.L0.map(parseCandidate).filter(
        (c): c is RouteCandidate => c !== null,
      );
      candidates.push(...l0Fallback);
    }

    return { tier, candidates };
  }

  async *stream(request: ModelGatewayRequest): AsyncIterable<CanonicalChunk> {
    const modelsCfg = this.ctx.configBus.getModelsConfig();
    const summary = this.ledger.getTodaySummary(modelsCfg);
    const { tier, candidates } = this.resolveCandidates(request);

    const failureTrail: string[] = [];
    let lastError: CanonicalChunk | null = null;
    let prevFailedCli: 'codex_cli' | 'gemini_cli' | null = null;

    for (const candidate of candidates) {
      const adapter = this.ctx.registry.getModelProvider(candidate.channel);
      if (!adapter) continue;

      // Skip CLI providers currently in 429 cooldown
      if (
        (candidate.channel === 'codex_cli' || candidate.channel === 'gemini_cli') &&
        this.cliQuota.isCoolingDown(candidate.channel)
      ) {
        failureTrail.push(`${candidate.channel}:${candidate.modelId} [skipped: cooldown]`);
        prevFailedCli = candidate.channel;
        continue;
      }

      // Hard budget circuit breaker: block paid L3/L2 API calls when LIMIT_100 reached,
      // while still allowing $0 subscription CLIs and L1/L0
      if (
        summary.budgetAlertLevel === 'LIMIT_100' &&
        !isFreeChannel(candidate.channel) &&
        (tier === 'L3' || tier === 'L2')
      ) {
        const msg = `Daily API hard budget limit ($${modelsCfg.budget.daily_hard_limit_usd}) reached; paid ${tier} API blocked.`;
        failureTrail.push(`${candidate.channel}:${candidate.modelId} [${msg}]`);
        lastError = {
          type: 'error',
          code: 'MR_BUDGET_EXCEEDED',
          message: msg,
          retryable: false,
        };
        continue;
      }

      if (prevFailedCli) {
        this.cliQuota.recordFailover(
          prevFailedCli,
          `${candidate.channel}:${candidate.modelId}`,
          `Horizontal failover on tier ${tier}`,
        );
        prevFailedCli = null;
      }

      const startMs = Date.now();
      const delegatedReq: ModelGatewayRequest = {
        ...request,
        routingHint: {
          ...request.routingHint,
          preferredTier: tier,
          overrideAlias: `${candidate.channel}:${candidate.modelId}`,
        },
      };

      let hadFallbackError = false;
      let yieldedContent = false;

      for await (const chunk of adapter.stream(delegatedReq)) {
        if (chunk.type === 'error') {
          const canFallback =
            !yieldedContent && (chunk.retryable || chunk.code === 'CFG_KEYCHAIN_UNAVAILABLE');
          if (canFallback) {
            hadFallbackError = true;
            lastError = chunk;
            failureTrail.push(`${candidate.channel}:${candidate.modelId} -> ${chunk.message}`);
            this.ctx.logger.warn('model-gateway', 'Candidate failed; trying horizontal fallback', {
              tier,
              channel: candidate.channel,
              model: candidate.modelId,
              code: chunk.code,
              error: chunk.message,
            });
            if (candidate.channel === 'codex_cli' || candidate.channel === 'gemini_cli') {
              prevFailedCli = candidate.channel;
            }
            this.stickyCache.invalidate(request.routingHint.sessionId);
            this.ledger.recordUsage({
              runId: request.routingHint.runId,
              sessionId: request.routingHint.sessionId,
              channel: candidate.channel,
              tier,
              model: candidate.modelId,
              usage: {
                inputTokens: 0,
                cachedInputTokens: 0,
                outputTokens: 0,
                reasoningTokens: 0,
                estimatedCostUsd: 0,
              },
              latencyMs: Date.now() - startMs,
              status: chunk.code === 'MR_CHANNEL_RATE_LIMITED' ? 'RATE_LIMITED' : 'ERROR',
            });
            break;
          }
          yield chunk;
          return;
        }

        if (chunk.type === 'text_delta' || chunk.type === 'tool_call_complete') {
          yieldedContent = true;
        }

        if (chunk.type === 'usage') {
          const { costUsd } = this.ledger.recordUsage({
            runId: request.routingHint.runId,
            sessionId: request.routingHint.sessionId,
            channel: candidate.channel,
            tier,
            model: candidate.modelId,
            usage: chunk.usage,
            latencyMs: Date.now() - startMs,
            status: 'OK',
          });
          this.stickyCache.pin(request.routingHint.sessionId, candidate.channel, candidate.modelId, tier);
          yield {
            type: 'usage',
            usage: { ...chunk.usage, estimatedCostUsd: costUsd },
          };
          continue;
        }

        yield chunk;
      }

      if (!hadFallbackError) return;
    }

    if (failureTrail.length > 1 && lastError?.type === 'error') {
      yield {
        ...lastError,
        message: `All ${failureTrail.length} candidates failed:\n- ${failureTrail.join('\n- ')}`,
      };
      return;
    }

    yield (
      lastError ?? {
        type: 'error',
        code: 'SYS_INTERNAL_ERROR',
        message: `No enabled ModelProviderAdapter available for tier ${tier}`,
        retryable: false,
      }
    );
  }

  async getQuotaSnapshot(): Promise<QuotaSnapshot> {
    const modelsCfg = this.ctx.configBus.getModelsConfig();
    const summary = this.ledger.getTodaySummary(modelsCfg);

    const hasCodex = Boolean(this.ctx.registry.getModelProvider('codex_cli'));
    const hasGeminiCli = Boolean(this.ctx.registry.getModelProvider('gemini_cli'));
    const codexView = this.cliQuota.getProviderView('codex_cli');
    const geminiView = this.cliQuota.getProviderView('gemini_cli');
    const codexWeekly = this.ctx.daos.cliQuota.getSnapshot('codex_cli', 'weekly');

    return {
      capturedAtMs: Date.now(),
      cli: {
        codex: {
          status: !hasCodex ? 'NOT_FOUND' : codexView.coolingDown ? 'COOLDOWN' : 'READY',
          usedIn5hWindow: codexView.usedRequests,
          usedInWeek: codexWeekly?.used_requests ?? codexView.usedRequests,
          cooldownUntilMs: codexView.cooldownUntilMs,
        },
        gemini: {
          status: !hasGeminiCli ? 'NOT_FOUND' : geminiView.coolingDown ? 'COOLDOWN' : 'READY',
          usedToday: geminiView.usedRequests,
          cooldownUntilMs: geminiView.cooldownUntilMs,
        },
      },
      api: {
        todayCostUsd: summary.todayCostUsd,
        dailySoftLimitUsd: modelsCfg.budget.daily_soft_limit_usd,
        dailyHardLimitUsd: modelsCfg.budget.daily_hard_limit_usd,
        cacheSavedTodayUsd: summary.cacheSavedTodayUsd,
        budgetAlertLevel: summary.budgetAlertLevel,
        byChannel: {},
      },
    };
  }
}
