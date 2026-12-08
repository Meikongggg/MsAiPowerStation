import {
  type CanonicalChunk,
  type ModelChannel,
  type ModelGateway,
  type ModelGatewayRequest,
  type ModelTier,
  type QuotaSnapshot,
} from '@powerstation/shared';
import type { KernelContext } from '../kernel/power-kernel.js';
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

/**
 * FR-MR-01 / T1.8 统一模型网关：
 * - 经 ModuleRegistry 动态发现已启用的 ModelProviderAdapter（零直接 import 具体模型模块）
 * - 支持 models.yaml 热读取、单轮覆写 (@L3 / openai_api:gpt-4o)、横向 Fallback 与账本落库
 */
export class HubModelGateway implements ModelGateway {
  private readonly ctx: KernelContext;
  private readonly ledger: ModelLedgerService;

  constructor(ctx: KernelContext) {
    this.ctx = ctx;
    this.ledger = new ModelLedgerService(ctx.daos.ledger);
  }

  private resolveCandidates(request: ModelGatewayRequest): { tier: ModelTier; candidates: RouteCandidate[] } {
    const modelsCfg = this.ctx.configBus.getModelsConfig();
    const override = request.routingHint.overrideAlias?.trim();

    if (override) {
      if (override === 'L0' || override === 'L1' || override === 'L2' || override === 'L3') {
        const specs = modelsCfg.tiers[override];
        return {
          tier: override,
          candidates: specs.map(parseCandidate).filter((c): c is RouteCandidate => c !== null),
        };
      }
      const explicit = parseCandidate(override);
      if (explicit) {
        return {
          tier: request.routingHint.preferredTier ?? 'L2',
          candidates: [explicit],
        };
      }
    }

    const tier: ModelTier = request.routingHint.preferredTier ?? 'L2';
    const specs = modelsCfg.tiers[tier];
    return {
      tier,
      candidates: specs.map(parseCandidate).filter((c): c is RouteCandidate => c !== null),
    };
  }

  async *stream(request: ModelGatewayRequest): AsyncIterable<CanonicalChunk> {
    const modelsCfg = this.ctx.configBus.getModelsConfig();
    const summary = this.ledger.getTodaySummary(modelsCfg);
    const { tier, candidates } = this.resolveCandidates(request);

    if (summary.budgetAlertLevel === 'LIMIT_100' && tier === 'L3') {
      yield {
        type: 'error',
        code: 'MR_BUDGET_EXCEEDED',
        message: `Daily API hard budget limit ($${modelsCfg.budget.daily_hard_limit_usd}) reached; L3 API blocked.`,
        retryable: false,
      };
      return;
    }

    let lastError: CanonicalChunk | null = null;

    for (const candidate of candidates) {
      const adapter = this.ctx.registry.getModelProvider(candidate.channel);
      if (!adapter) continue;

      const startMs = Date.now();
      const delegatedReq: ModelGatewayRequest = {
        ...request,
        routingHint: {
          ...request.routingHint,
          preferredTier: tier,
          overrideAlias: `${candidate.channel}:${candidate.modelId}`,
        },
      };

      let hadRetryableError = false;
      let yieldedContent = false;

      for await (const chunk of adapter.stream(delegatedReq)) {
        if (chunk.type === 'error') {
          const canFallback =
            !yieldedContent && (chunk.retryable || chunk.code === 'CFG_KEYCHAIN_UNAVAILABLE');
          if (canFallback) {
            hadRetryableError = true;
            lastError = chunk;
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
          yield {
            type: 'usage',
            usage: { ...chunk.usage, estimatedCostUsd: costUsd },
          };
          continue;
        }

        yield chunk;
      }

      if (!hadRetryableError) return;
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
    return {
      capturedAtMs: Date.now(),
      cli: {
        codex: { status: 'NOT_FOUND', usedIn5hWindow: 0, usedInWeek: 0, cooldownUntilMs: null },
        gemini: { status: 'NOT_FOUND', usedToday: 0, cooldownUntilMs: null },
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
