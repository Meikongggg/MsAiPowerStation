import {
  HubError,
  type CanonicalChunk,
  type ModelGatewayRequest,
  type ModelProviderAdapter,
  type ModuleRuntimeStatus,
} from '@powerstation/shared';
import { compileCanonicalIrForVendor, sanitizeToolsForVendor } from '../../model/ir-compiler.js';

export type FetchLike = typeof fetch;

export interface GeminiProviderOptions {
  getApiKey: () => string | undefined;
  defaultModel?: string;
  baseUrl?: string;
  fetchFn?: FetchLike;
}

function compileContentsToGemini(request: ModelGatewayRequest): Array<Record<string, unknown>> {
  const contents: Array<Record<string, unknown>> = [];

  for (const msg of request.messages) {
    if (msg.role === 'system') continue;
    const role = msg.role === 'assistant' ? 'model' : 'user';
    const parts: Array<Record<string, unknown>> = [];

    for (const block of msg.blocks) {
      if (block.type === 'text') {
        parts.push({ text: block.text });
      } else if (block.type === 'tool_call') {
        parts.push({
          functionCall: {
            name: block.toolName,
            args: JSON.parse(block.argsJson || '{}'),
          },
        });
      } else if (block.type === 'tool_result') {
        parts.push({
          functionResponse: {
            name: block.toolName,
            response: { content: block.content, isError: block.isError },
          },
        });
      }
    }

    if (parts.length > 0) {
      contents.push({ role, parts });
    }
  }

  if (request.volatileTailText) {
    contents.push({ role: 'user', parts: [{ text: request.volatileTailText }] });
  }

  return contents;
}

export class GeminiApiProvider implements ModelProviderAdapter {
  public readonly channel = 'gemini_api' as const;
  public readonly supportsPromptCache = true;

  private readonly getApiKey: () => string | undefined;
  private readonly defaultModel: string;
  private readonly baseUrl: string;
  private readonly fetchFn: FetchLike;

  constructor(options: GeminiProviderOptions) {
    this.getApiKey = options.getApiKey;
    this.defaultModel = options.defaultModel ?? 'gemini-3.8-flash';
    this.baseUrl = (options.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '');
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async *stream(request: ModelGatewayRequest): AsyncIterable<CanonicalChunk> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      yield {
        type: 'error',
        code: 'CFG_KEYCHAIN_UNAVAILABLE',
        message: 'Missing gemini.api_key in Keychain',
        retryable: false,
      };
      return;
    }

    const tier = request.routingHint.preferredTier ?? 'L1';
    const modelId =
      request.routingHint.overrideAlias?.startsWith('gemini_api:')
        ? request.routingHint.overrideAlias.slice('gemini_api:'.length)
        : this.defaultModel;

    const systemText = [
      request.systemBlocks.l0SystemPrompt,
      request.systemBlocks.l2FrozenProfileAndSkillsIndex,
      request.systemBlocks.l3TaskAnchorAndWorkingState,
    ]
      .filter(Boolean)
      .join('\n\n');

    const sortedTools = sanitizeToolsForVendor(request.tools, 'gemini');
    const compiledIr = compileCanonicalIrForVendor(request.messages, 'gemini');

    const body: Record<string, unknown> = {
      contents: compileContentsToGemini({ ...request, messages: compiledIr.messages }),
    };
    if (systemText) {
      body['systemInstruction'] = { parts: [{ text: systemText }] };
    }
    if (sortedTools.length > 0) {
      body['tools'] = [
        {
          functionDeclarations: sortedTools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.inputJsonSchema,
          })),
        },
      ];
    }
    if (request.routingHint.maxOutputTokens) {
      body['generationConfig'] = { maxOutputTokens: request.routingHint.maxOutputTokens };
    }

    const url = `${this.baseUrl}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`;
    const fetchInit: RequestInit = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(body),
    };
    if (request.abortSignal) fetchInit.signal = request.abortSignal;

    const resp = await this.fetchFn(url, fetchInit);

    if (!resp.ok || !resp.body) {
      const errText = await resp.text().catch(() => '');
      yield {
        type: 'error',
        code: resp.status === 429 ? 'MR_CHANNEL_RATE_LIMITED' : 'SYS_INTERNAL_ERROR',
        message: `Gemini API error (${resp.status}): ${errText}`,
        retryable: resp.status === 429 || resp.status >= 500,
      };
      return;
    }

    yield { type: 'meta', channel: 'gemini_api', modelId, tier };

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let hasToolCall = false;
    let callCounter = 0;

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
        if (!dataStr) continue;

        let parsed: {
          candidates?: Array<{
            content?: {
              parts?: Array<{
                text?: string;
                functionCall?: { name: string; args?: Record<string, unknown> };
              }>;
            };
          }>;
          usageMetadata?: {
            promptTokenCount?: number;
            cachedContentTokenCount?: number;
            candidatesTokenCount?: number;
            thoughtsTokenCount?: number;
          };
        };
        try {
          parsed = JSON.parse(dataStr);
        } catch {
          continue;
        }

        const parts = parsed.candidates?.[0]?.content?.parts ?? [];
        for (const p of parts) {
          if (p.text) {
            yield { type: 'text_delta', text: p.text };
          }
          if (p.functionCall) {
            hasToolCall = true;
            callCounter += 1;
            yield {
              type: 'tool_call_complete',
              callId: `gem_call_${callCounter}`,
              toolName: p.functionCall.name,
              argsJson: JSON.stringify(p.functionCall.args ?? {}),
            };
          }
        }

        if (parsed.usageMetadata) {
          yield {
            type: 'usage',
            usage: {
              inputTokens: parsed.usageMetadata.promptTokenCount ?? 0,
              cachedInputTokens: parsed.usageMetadata.cachedContentTokenCount ?? 0,
              outputTokens: parsed.usageMetadata.candidatesTokenCount ?? 0,
              reasoningTokens: parsed.usageMetadata.thoughtsTokenCount ?? 0,
              estimatedCostUsd: 0,
            },
          };
        }
      }
    }

    yield { type: 'done', finishReason: hasToolCall ? 'tool_calls' : 'stop' };
  }

  async probeHealth(): Promise<ModuleRuntimeStatus> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      return {
        moduleId: 'model-gemini-api',
        enabled: true,
        lifecycleState: 'DEGRADED',
        health: 'DEGRADED',
        summary: 'gemini.api_key 未配置',
        lastCheckedAtMs: Date.now(),
      };
    }
    return {
      moduleId: 'model-gemini-api',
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
      throw new HubError('CFG_KEYCHAIN_UNAVAILABLE', 'gemini.api_key not configured', 400);
    }
    const start = Date.now();
    const resp = await this.fetchFn(`${this.baseUrl}/models`, {
      method: 'GET',
      headers: { 'x-goog-api-key': apiKey },
    });
    const latencyMs = Date.now() - start;
    return {
      ok: resp.ok,
      latencyMs,
      detail: resp.ok ? `HTTP 200 (${latencyMs}ms)` : `HTTP ${resp.status}`,
    };
  }
}
