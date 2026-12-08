import type {
  CanonicalChunk,
  ModelGatewayRequest,
  ModelProviderAdapter,
  ModuleRuntimeStatus,
} from '@powerstation/shared';
import type { CliQuotaManager } from '../../model/cli-quota-manager.js';
import {
  probeGeminiCliBinary,
  runGeminiCliProcess,
  type GeminiCliRunOptions,
  type GeminiCliRunResult,
} from './runner.js';

export interface GeminiCliProviderOptions {
  bin?: string;
  quotaManager?: CliQuotaManager;
  silenceTimeoutMs?: number;
  totalTimeoutMs?: number;
  runProcess?: (opts: GeminiCliRunOptions) => Promise<GeminiCliRunResult>;
  probeBin?: () => { ok: boolean; detail: string };
}

function buildCliPrompt(request: ModelGatewayRequest): string {
  const parts: string[] = [];
  if (request.systemBlocks.l0SystemPrompt) {
    parts.push(`[System]\n${request.systemBlocks.l0SystemPrompt}`);
  }
  if (request.systemBlocks.l2FrozenProfileAndSkillsIndex) {
    parts.push(`[Context]\n${request.systemBlocks.l2FrozenProfileAndSkillsIndex}`);
  }
  if (request.systemBlocks.l3TaskAnchorAndWorkingState) {
    parts.push(`[WorkingState]\n${request.systemBlocks.l3TaskAnchorAndWorkingState}`);
  }
  for (const msg of request.messages) {
    const text = msg.blocks
      .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    if (text) parts.push(`[${msg.role}]\n${text}`);
  }
  if (request.volatileTailText) {
    parts.push(`[User]\n${request.volatileTailText}`);
  }
  return parts.join('\n\n');
}

export class GeminiCliProvider implements ModelProviderAdapter {
  public readonly channel = 'gemini_cli' as const;
  public readonly supportsPromptCache = false;

  private readonly bin: string;
  private readonly quotaManager: CliQuotaManager | undefined;
  private readonly silenceTimeoutMs: number;
  private readonly totalTimeoutMs: number;
  private readonly runProcess: (opts: GeminiCliRunOptions) => Promise<GeminiCliRunResult>;
  private readonly probeBin: () => { ok: boolean; detail: string };

  constructor(options: GeminiCliProviderOptions = {}) {
    this.bin = options.bin ?? 'agy';
    this.quotaManager = options.quotaManager;
    this.silenceTimeoutMs = options.silenceTimeoutMs ?? 90_000;
    this.totalTimeoutMs = options.totalTimeoutMs ?? 600_000;
    this.runProcess = options.runProcess ?? runGeminiCliProcess;
    this.probeBin = options.probeBin ?? (() => probeGeminiCliBinary(this.bin));
  }

  async *stream(request: ModelGatewayRequest): AsyncIterable<CanonicalChunk> {
    if (this.quotaManager?.isCoolingDown('gemini_cli')) {
      yield {
        type: 'error',
        code: 'MR_CHANNEL_RATE_LIMITED',
        message: 'Gemini CLI is currently in 429 cooldown window',
        retryable: true,
      };
      return;
    }

    const tier = request.routingHint.preferredTier ?? 'L2';
    const modelId =
      request.routingHint.overrideAlias?.startsWith('gemini_cli:')
        ? request.routingHint.overrideAlias.slice('gemini_cli:'.length)
        : 'auto';

    yield { type: 'meta', channel: 'gemini_cli', modelId, tier };

    const prompt = buildCliPrompt(request);
    const bufferedChunks: string[] = [];

    const result = await this.runProcess({
      bin: this.bin,
      prompt,
      model: modelId,
      mode: 'plan',
      silenceTimeoutMs: this.silenceTimeoutMs,
      totalTimeoutMs: this.totalTimeoutMs,
      ...(request.abortSignal ? { abortSignal: request.abortSignal } : {}),
      onChunk: (text) => {
        bufferedChunks.push(text);
      },
    });

    if (result.aborted) {
      yield {
        type: 'error',
        code: 'AR_TASK_CANCELLED',
        message: 'Gemini CLI execution aborted',
        retryable: false,
      };
      return;
    }

    if (result.rateLimited) {
      this.quotaManager?.markRateLimited('gemini_cli', { detail: result.stderr.slice(0, 300) });
      yield {
        type: 'error',
        code: 'MR_CHANNEL_RATE_LIMITED',
        message: `Gemini CLI rate limited: ${result.stderr.slice(0, 240)}`,
        retryable: true,
      };
      return;
    }

    if (result.timedOut) {
      yield {
        type: 'error',
        code: 'SYS_INTERNAL_ERROR',
        message: `Gemini CLI ${result.timedOut} timeout exceeded; process group killed`,
        retryable: true,
      };
      return;
    }

    if (result.exitCode !== 0) {
      yield {
        type: 'error',
        code: 'SYS_INTERNAL_ERROR',
        message: `Gemini CLI exited with code ${result.exitCode}: ${result.stderr.slice(0, 300)}`,
        retryable: true,
      };
      return;
    }

    const finalText = bufferedChunks.length > 0 ? bufferedChunks.join('') : result.stdout;
    if (finalText) {
      yield { type: 'text_delta', text: finalText };
    }

    const estIn = Math.ceil(prompt.length / 4);
    const estOut = Math.ceil(finalText.length / 4);
    this.quotaManager?.recordRequest('gemini_cli', estIn + estOut);

    yield {
      type: 'usage',
      usage: {
        inputTokens: estIn,
        cachedInputTokens: 0,
        outputTokens: estOut,
        reasoningTokens: 0,
        estimatedCostUsd: 0,
      },
    };
    yield { type: 'done', finishReason: 'stop' };
  }

  async probeHealth(): Promise<ModuleRuntimeStatus> {
    const binCheck = this.probeBin();
    const cooling = this.quotaManager?.isCoolingDown('gemini_cli') ?? false;
    const health = !binCheck.ok ? 'DEGRADED' : cooling ? 'DEGRADED' : 'HEALTHY';
    return {
      moduleId: 'model-gemini-cli',
      enabled: true,
      lifecycleState: health === 'HEALTHY' ? 'RUNNING' : 'DEGRADED',
      health,
      summary: !binCheck.ok
        ? `CLI 未就绪: ${binCheck.detail}`
        : cooling
          ? '429 冷却中（已自动切备选池）'
          : `Ready (${binCheck.detail})`,
      lastCheckedAtMs: Date.now(),
    };
  }
}
