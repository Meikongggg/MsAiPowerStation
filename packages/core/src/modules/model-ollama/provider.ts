import type {
  CanonicalChunk,
  ModelGatewayRequest,
  ModelProviderAdapter,
  ModuleRuntimeStatus,
} from '@powerstation/shared';

export type FetchLike = typeof fetch;

export interface OllamaProviderOptions {
  baseUrl?: string;
  defaultModel?: string;
  fetchFn?: FetchLike;
}

function buildOllamaMessages(request: ModelGatewayRequest): Array<{ role: string; content: string }> {
  const out: Array<{ role: string; content: string }> = [];
  const sys = [
    request.systemBlocks.l0SystemPrompt,
    request.systemBlocks.l2FrozenProfileAndSkillsIndex,
    request.systemBlocks.l3TaskAnchorAndWorkingState,
  ]
    .filter(Boolean)
    .join('\n\n');
  if (sys) out.push({ role: 'system', content: sys });

  for (const m of request.messages) {
    const text = m.blocks
      .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    if (text) out.push({ role: m.role === 'tool' ? 'user' : m.role, content: text });
  }
  if (request.volatileTailText) {
    out.push({ role: 'user', content: request.volatileTailText });
  }
  return out;
}

export class OllamaLocalProvider implements ModelProviderAdapter {
  public readonly channel = 'ollama_local' as const;
  public readonly supportsPromptCache = false;

  private readonly baseUrl: string;
  private readonly defaultModel: string;
  private readonly fetchFn: FetchLike;

  constructor(options: OllamaProviderOptions = {}) {
    this.baseUrl = (options.baseUrl ?? 'http://127.0.0.1:11434').replace(/\/$/, '');
    this.defaultModel = options.defaultModel ?? 'qwen2.5-coder:7b';
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async *stream(request: ModelGatewayRequest): AsyncIterable<CanonicalChunk> {
    const modelId =
      request.routingHint.overrideAlias?.startsWith('ollama_local:')
        ? request.routingHint.overrideAlias.slice('ollama_local:'.length)
        : this.defaultModel;

    const init: RequestInit = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modelId,
        messages: buildOllamaMessages(request),
        stream: true,
      }),
    };
    if (request.abortSignal) init.signal = request.abortSignal;

    let resp: Response;
    try {
      resp = await this.fetchFn(`${this.baseUrl}/api/chat`, init);
    } catch (err) {
      yield {
        type: 'error',
        code: 'SYS_INTERNAL_ERROR',
        message: `Ollama unreachable: ${err instanceof Error ? err.message : String(err)}`,
        retryable: true,
      };
      return;
    }

    if (!resp.ok || !resp.body) {
      const txt = await resp.text().catch(() => '');
      yield {
        type: 'error',
        code: 'SYS_INTERNAL_ERROR',
        message: `Ollama error (${resp.status}): ${txt}`,
        retryable: resp.status >= 500,
      };
      return;
    }

    yield { type: 'meta', channel: 'ollama_local', modelId, tier: 'L0' };

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let promptTokens = 0;
    let outputTokens = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as {
            message?: { content?: string };
            done?: boolean;
            prompt_eval_count?: number;
            eval_count?: number;
          };
          if (parsed.message?.content) {
            yield { type: 'text_delta', text: parsed.message.content };
          }
          if (parsed.prompt_eval_count) promptTokens = parsed.prompt_eval_count;
          if (parsed.eval_count) outputTokens = parsed.eval_count;
        } catch {
          // ignore malformed NDJSON chunk
        }
      }
    }

    yield {
      type: 'usage',
      usage: {
        inputTokens: promptTokens,
        cachedInputTokens: 0,
        outputTokens,
        reasoningTokens: 0,
        estimatedCostUsd: 0,
      },
    };
    yield { type: 'done', finishReason: 'stop' };
  }

  async testConnectivity(): Promise<{ ok: boolean; detail: string }> {
    try {
      const resp = await this.fetchFn(`${this.baseUrl}/api/tags`);
      if (!resp.ok) return { ok: false, detail: `HTTP ${resp.status}` };
      return { ok: true, detail: `Ollama reachable (${this.baseUrl})` };
    } catch (err) {
      return {
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async probeHealth(): Promise<ModuleRuntimeStatus> {
    const check = await this.testConnectivity();
    return {
      moduleId: 'model-ollama',
      enabled: true,
      lifecycleState: check.ok ? 'RUNNING' : 'DEGRADED',
      health: check.ok ? 'HEALTHY' : 'DEGRADED',
      summary: check.ok ? `Ready (${this.defaultModel})` : `Ollama 未运行: ${check.detail}`,
      lastCheckedAtMs: Date.now(),
    };
  }
}
