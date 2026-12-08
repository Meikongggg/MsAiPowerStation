import {
  HubError,
  type CanonicalChunk,
  type CanonicalMessage,
  type ModelGatewayRequest,
  type ModelProviderAdapter,
  type ModuleRuntimeStatus,
} from '@powerstation/shared';
import { compileCanonicalIrForVendor } from '../../model/ir-compiler.js';

export type FetchLike = typeof fetch;

export interface OpenAiProviderOptions {
  getApiKey: () => string | undefined;
  defaultModel?: string;
  baseUrl?: string;
  fetchFn?: FetchLike;
}

function compileMessagesToOpenAi(request: ModelGatewayRequest): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const systemText = [
    request.systemBlocks.l0SystemPrompt,
    request.systemBlocks.l2FrozenProfileAndSkillsIndex,
    request.systemBlocks.l3TaskAnchorAndWorkingState,
  ]
    .filter(Boolean)
    .join('\n\n');

  if (systemText) {
    out.push({ role: 'system', content: systemText });
  }

  const compiled = compileCanonicalIrForVendor(request.messages, 'openai');
  for (const msg of compiled.messages) {
    out.push(...compileSingleMessage(msg));
  }

  if (request.volatileTailText) {
    out.push({ role: 'user', content: request.volatileTailText });
  }

  return out;
}

function compileSingleMessage(msg: CanonicalMessage): Array<Record<string, unknown>> {
  if (msg.role === 'tool') {
    return msg.blocks
      .filter((b): b is Extract<typeof b, { type: 'tool_result' }> => b.type === 'tool_result')
      .map((b) => ({
        role: 'tool',
        tool_call_id: b.callId.slice(0, 40),
        content: b.content,
      }));
  }

  const textParts = msg.blocks
    .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('\n');

  const toolCalls = msg.blocks
    .filter((b): b is Extract<typeof b, { type: 'tool_call' }> => b.type === 'tool_call')
    .map((b) => ({
      id: b.callId.slice(0, 40),
      type: 'function',
      function: { name: b.toolName, arguments: b.argsJson },
    }));

  const entry: Record<string, unknown> = {
    role: msg.role,
    content: textParts || null,
  };
  if (toolCalls.length > 0) {
    entry['tool_calls'] = toolCalls;
  }
  return [entry];
}

export class OpenAiApiProvider implements ModelProviderAdapter {
  public readonly channel = 'openai_api' as const;
  public readonly supportsPromptCache = true;

  private readonly getApiKey: () => string | undefined;
  private readonly defaultModel: string;
  private readonly baseUrl: string;
  private readonly fetchFn: FetchLike;

  constructor(options: OpenAiProviderOptions) {
    this.getApiKey = options.getApiKey;
    this.defaultModel = options.defaultModel ?? 'gpt-6.2-sol';
    this.baseUrl = (options.baseUrl ?? 'https://api.openai.com/v1').replace(/\/$/, '');
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async *stream(request: ModelGatewayRequest): AsyncIterable<CanonicalChunk> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      yield {
        type: 'error',
        code: 'CFG_KEYCHAIN_UNAVAILABLE',
        message: 'Missing openai.api_key in Keychain',
        retryable: false,
      };
      return;
    }

    const tier = request.routingHint.preferredTier ?? 'L2';
    const modelId =
      request.routingHint.overrideAlias?.startsWith('openai_api:')
        ? request.routingHint.overrideAlias.slice('openai_api:'.length)
        : this.defaultModel;

    const sortedTools = [...request.tools]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputJsonSchema,
        },
      }));

    const body: Record<string, unknown> = {
      model: modelId,
      messages: compileMessagesToOpenAi(request),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (sortedTools.length > 0) body['tools'] = sortedTools;
    if (request.routingHint.maxOutputTokens) {
      body['max_tokens'] = request.routingHint.maxOutputTokens;
    }

    const fetchInit: RequestInit = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
    };
    if (request.abortSignal) fetchInit.signal = request.abortSignal;

    const resp = await this.fetchFn(`${this.baseUrl}/chat/completions`, fetchInit);

    if (!resp.ok || !resp.body) {
      const errText = await resp.text().catch(() => '');
      yield {
        type: 'error',
        code: resp.status === 429 ? 'MR_CHANNEL_RATE_LIMITED' : 'SYS_INTERNAL_ERROR',
        message: `OpenAI API error (${resp.status}): ${errText}`,
        retryable: resp.status === 429 || resp.status >= 500,
      };
      return;
    }

    yield { type: 'meta', channel: 'openai_api', modelId, tier };

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const pendingToolCalls = new Map<number, { id: string; name: string; args: string }>();
    let finishReason: 'stop' | 'tool_calls' | 'length' | 'aborted' = 'stop';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const dataStr = line.slice(5).trim();
        if (dataStr === '[DONE]') continue;

        let parsed: {
          choices?: Array<{
            delta?: {
              content?: string;
              tool_calls?: Array<{
                index: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
            finish_reason?: string | null;
          }>;
          usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            prompt_tokens_details?: { cached_tokens?: number };
            completion_tokens_details?: { reasoning_tokens?: number };
          };
        };
        try {
          parsed = JSON.parse(dataStr);
        } catch {
          continue;
        }

        const choice = parsed.choices?.[0];
        if (choice?.delta?.content) {
          yield { type: 'text_delta', text: choice.delta.content };
        }
        if (choice?.delta?.tool_calls) {
          for (const tc of choice.delta.tool_calls) {
            const existing = pendingToolCalls.get(tc.index) ?? { id: '', name: '', args: '' };
            if (tc.id) existing.id = tc.id;
            if (tc.function?.name) existing.name += tc.function.name;
            if (tc.function?.arguments) existing.args += tc.function.arguments;
            pendingToolCalls.set(tc.index, existing);
          }
        }
        if (choice?.finish_reason) {
          if (choice.finish_reason === 'tool_calls') finishReason = 'tool_calls';
          else if (choice.finish_reason === 'length') finishReason = 'length';
          else finishReason = 'stop';
        }
        if (parsed.usage) {
          const inputTokens = parsed.usage.prompt_tokens ?? 0;
          const cachedInputTokens = parsed.usage.prompt_tokens_details?.cached_tokens ?? 0;
          const outputTokens = parsed.usage.completion_tokens ?? 0;
          const reasoningTokens = parsed.usage.completion_tokens_details?.reasoning_tokens ?? 0;
          yield {
            type: 'usage',
            usage: {
              inputTokens,
              cachedInputTokens,
              outputTokens,
              reasoningTokens,
              estimatedCostUsd: 0,
            },
          };
        }
      }
    }

    for (const tc of pendingToolCalls.values()) {
      yield {
        type: 'tool_call_complete',
        callId: tc.id || `call_${Date.now()}`,
        toolName: tc.name,
        argsJson: tc.args || '{}',
      };
    }

    yield { type: 'done', finishReason };
  }

  async probeHealth(): Promise<ModuleRuntimeStatus> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      return {
        moduleId: 'model-openai-api',
        enabled: true,
        lifecycleState: 'DEGRADED',
        health: 'DEGRADED',
        summary: 'openai.api_key 未配置',
        lastCheckedAtMs: Date.now(),
      };
    }
    return {
      moduleId: 'model-openai-api',
      enabled: true,
      lifecycleState: 'RUNNING',
      health: 'HEALTHY',
      summary: `Ready (${this.defaultModel})`,
      lastCheckedAtMs: Date.now(),
    };
  }

  async testConnectivity(): Promise<{ ok: boolean; latencyMs: number; detail: string }> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new HubError('CFG_KEYCHAIN_UNAVAILABLE', 'openai.api_key not configured', 400);
    }
    const start = Date.now();
    const resp = await this.fetchFn(`${this.baseUrl}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    const latencyMs = Date.now() - start;
    return {
      ok: resp.ok,
      latencyMs,
      detail: resp.ok ? `HTTP 200 (${latencyMs}ms)` : `HTTP ${resp.status}`,
    };
  }
}
