import type {
  BudgetAlertLevel,
  ModelChannel,
  ModelsConfig,
  ModelTier,
  TokenUsage,
} from '@powerstation/shared';
import type { LedgerDao } from '../db/index.js';

interface ModelPricePer1M {
  input: number;
  cachedInput: number;
  output: number;
}

const DEFAULT_PRICES: Record<string, ModelPricePer1M> = {
  // 2026 mainstream Gemini & OpenAI API tiers
  'gemini-3.5-flash-lite': { input: 0.1, cachedInput: 0.025, output: 0.4 },
  'gemini-3.8-flash': { input: 0.75, cachedInput: 0.075, output: 3.75 },
  'gemini-4-neon': { input: 3.0, cachedInput: 0.3, output: 15.0 },
  'gemini-4-carbon': { input: 4.0, cachedInput: 0.4, output: 20.0 },
  'gpt-6-luna': { input: 0.1, cachedInput: 0.01, output: 0.5 },
  'gpt-6.2-sol': { input: 2.0, cachedInput: 0.1, output: 10.0 },
  'gpt-6.2-astra': { input: 8.0, cachedInput: 0.4, output: 40.0 },
  'gpt-5-mini': { input: 0.25, cachedInput: 0.025, output: 2.0 },
  'gpt-5': { input: 1.25, cachedInput: 0.13, output: 10.0 },
  o3: { input: 2.0, cachedInput: 0.5, output: 8.0 },
  // Legacy compatibility
  'gpt-4o': { input: 2.5, cachedInput: 1.25, output: 10.0 },
  'gpt-4o-mini': { input: 0.15, cachedInput: 0.075, output: 0.6 },
  'o3-mini': { input: 1.1, cachedInput: 0.55, output: 4.4 },
  'gemini-2.5-flash': { input: 0.15, cachedInput: 0.0375, output: 0.6 },
  'gemini-2.5-pro': { input: 1.25, cachedInput: 0.3125, output: 10.0 },
};

export function estimateUsageCost(
  channel: ModelChannel,
  model: string,
  usage: Omit<TokenUsage, 'estimatedCostUsd'>,
): { costUsd: number; cacheSavedUsd: number } {
  if (channel === 'codex_cli' || channel === 'gemini_cli' || channel === 'ollama_local') {
    return { costUsd: 0, cacheSavedUsd: 0 };
  }
  const price = DEFAULT_PRICES[model] ?? { input: 1.0, cachedInput: 0.5, output: 4.0 };
  const uncachedIn = Math.max(0, usage.inputTokens - usage.cachedInputTokens);
  const costUsd =
    (uncachedIn * price.input +
      usage.cachedInputTokens * price.cachedInput +
      usage.outputTokens * price.output) /
    1_000_000;
  const cacheSavedUsd =
    (usage.cachedInputTokens * Math.max(0, price.input - price.cachedInput)) / 1_000_000;
  return { costUsd, cacheSavedUsd };
}

export class ModelLedgerService {
  constructor(private readonly ledgerDao: LedgerDao) {}

  recordUsage(params: {
    runId?: string;
    sessionId?: string;
    channel: ModelChannel;
    tier: ModelTier;
    model: string;
    usage: TokenUsage;
    latencyMs: number;
    status: 'OK' | 'RATE_LIMITED' | 'ERROR' | 'TIMEOUT';
  }): { costUsd: number; cacheSavedUsd: number } {
    const { costUsd, cacheSavedUsd } = estimateUsageCost(params.channel, params.model, params.usage);
    const provider =
      params.channel === 'openai_api' || params.channel === 'codex_cli'
        ? 'openai'
        : params.channel === 'gemini_api' || params.channel === 'gemini_cli'
          ? 'google'
          : 'ollama';

    this.ledgerDao.record({
      runId: params.runId ?? null,
      sessionId: params.sessionId ?? null,
      channel: params.channel,
      tier: params.tier,
      provider,
      model: params.model,
      inputTokens: params.usage.inputTokens,
      cachedInputTokens: params.usage.cachedInputTokens,
      outputTokens: params.usage.outputTokens,
      reasoningTokens: params.usage.reasoningTokens,
      costUsd,
      cacheSavedUsd,
      latencyMs: params.latencyMs,
      status: params.status,
    });

    return { costUsd, cacheSavedUsd };
  }

  getTodaySummary(modelsConfig: ModelsConfig): {
    todayCostUsd: number;
    cacheSavedTodayUsd: number;
    requests: number;
    budgetAlertLevel: BudgetAlertLevel;
  } {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const { totalCostUsd, totalCacheSavedUsd, requests } = this.ledgerDao.sumCostSince(
      startOfDay.getTime(),
    );

    let budgetAlertLevel: BudgetAlertLevel = 'NORMAL';
    if (totalCostUsd >= modelsConfig.budget.daily_hard_limit_usd) {
      budgetAlertLevel = 'LIMIT_100';
    } else if (totalCostUsd >= modelsConfig.budget.daily_soft_limit_usd) {
      budgetAlertLevel = 'WARN_80';
    }

    return {
      todayCostUsd: totalCostUsd,
      cacheSavedTodayUsd: totalCacheSavedUsd,
      requests,
      budgetAlertLevel,
    };
  }
}
