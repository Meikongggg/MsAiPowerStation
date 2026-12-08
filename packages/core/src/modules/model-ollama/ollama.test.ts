import { describe, expect, it } from 'vitest';
import type { CanonicalChunk, ModelGatewayRequest } from '@powerstation/shared';
import { OllamaLocalProvider } from './provider.js';

function ndjsonResponse(lines: string[], status = 200): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(lines.join('\n') + '\n'));
      controller.close();
    },
  });
  return new Response(stream, { status });
}

describe('T2.4 model-ollama L0 offline fallback provider', () => {
  it('streams NDJSON chunks at $0 cost and reports L0 tier', async () => {
    const provider = new OllamaLocalProvider({
      fetchFn: async () =>
        ndjsonResponse([
          JSON.stringify({ message: { content: '[离线] ' }, done: false }),
          JSON.stringify({ message: { content: '本地回复' }, done: true, prompt_eval_count: 20, eval_count: 10 }),
        ]),
    });

    const req: ModelGatewayRequest = {
      systemBlocks: { l0SystemPrompt: 'sys', l2FrozenProfileAndSkillsIndex: '', l3TaskAnchorAndWorkingState: '' },
      tools: [],
      messages: [],
      volatileTailText: 'offline ping',
      routingHint: {
        sessionId: 'chat:main',
        runId: 'run_ollama_1',
        preferredTier: 'L0',
        reasoningEffort: 'low',
        preferSubscriptionCli: false,
      },
    };

    const chunks: CanonicalChunk[] = [];
    for await (const c of provider.stream(req)) {
      chunks.push(c);
    }

    expect(chunks.some((c) => c.type === 'meta' && c.tier === 'L0')).toBe(true);
    expect(chunks.filter((c) => c.type === 'text_delta').map((c) => c.text).join('')).toBe('[离线] 本地回复');
    const usage = chunks.find((c) => c.type === 'usage');
    expect(usage?.type === 'usage' && usage.usage.estimatedCostUsd).toBe(0);
  });

  it('degrades health cleanly when Ollama daemon is not running', async () => {
    const provider = new OllamaLocalProvider({
      fetchFn: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    const health = await provider.probeHealth();
    expect(health.health).toBe('DEGRADED');
  });
});
