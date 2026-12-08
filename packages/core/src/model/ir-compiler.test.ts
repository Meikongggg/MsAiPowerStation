import { describe, expect, it } from 'vitest';
import type { CanonicalMessage, MediaAssetRef } from '@powerstation/shared';
import {
  compileCanonicalIrForVendor,
  resolveMediaAssetForTarget,
  sanitizeJsonSchemaForVendor,
} from './ir-compiler.js';

describe('T2.5 Canonical IR cross-vendor compiler', () => {
  it('strips Gemini thoughtSignature, closes orphan tool calls, truncates >40-char callIds, and merges adjacent roles', () => {
    const longCallId = 'call_' + 'a'.repeat(55);
    const history: CanonicalMessage[] = [
      { msgId: 'm1', sessionId: 'chat:main', tainted: false, role: 'user', blocks: [{ type: 'text', text: 'Part 1' }], createdAtMs: 1 },
      { msgId: 'm2', sessionId: 'chat:main', tainted: false, role: 'user', blocks: [{ type: 'text', text: 'Part 2' }], createdAtMs: 2 },
      {
        msgId: 'm3',
        sessionId: 'chat:main',
        tainted: false,
        role: 'assistant',
        createdAtMs: 3,
        blocks: [
          {
            type: 'reasoning',
            text: 'Check logs first',
            originProvider: 'gemini',
            rawSignature: 'opaque_gemini_thought_sig_xyz',
          },
          {
            type: 'tool_call',
            callId: longCallId,
            toolName: 'read_file',
            argsJson: '{"path":"README.md"}',
          },
        ],
      },
    ];

    const compiled = compileCanonicalIrForVendor(history, 'openai');
    expect(compiled.strippedReasoningSignatures).toBe(1);
    expect(compiled.synthesizedOrphanToolResults).toBe(1);

    // Adjacent user messages merged
    expect(compiled.messages[0]?.role).toBe('user');
    expect(compiled.messages[0]?.blocks).toHaveLength(2);

    // Assistant reasoning downgraded to <prior_reasoning> text without rawSignature
    const assistantMsg = compiled.messages[1];
    expect(assistantMsg?.role).toBe('assistant');
    expect(assistantMsg?.blocks.some((b) => b.type === 'reasoning')).toBe(false);
    expect(
      assistantMsg?.blocks.some(
        (b) => b.type === 'text' && b.text.includes('<prior_reasoning>'),
      ),
    ).toBe(true);

    // OpenAI tool_call_id <= 40 chars and orphan closed
    const toolCall = assistantMsg?.blocks.find((b) => b.type === 'tool_call');
    const toolResMsg = compiled.messages[2];
    const toolRes = toolResMsg?.blocks.find((b) => b.type === 'tool_result');
    expect(toolCall?.type === 'tool_call' && toolCall.callId.length).toBeLessThanOrEqual(40);
    expect(toolRes?.type === 'tool_result' && toolRes.content).toBe('interrupted_by_channel_switch');
    expect(toolCall?.type === 'tool_call' && toolRes?.type === 'tool_result' && toolCall.callId).toBe(
      toolRes?.type === 'tool_result' ? toolRes.callId : '',
    );
  });

  it('sanitizes Gemini-incompatible JSON Schema keys and re-uploads expired 48h Gemini media URI', async () => {
    const cleaned = sanitizeJsonSchemaForVendor(
      {
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        additionalProperties: false,
        properties: {
          cmd: { type: 'string', default: 'ls' },
        },
      },
      'gemini',
    );
    expect(cleaned['additionalProperties']).toBeUndefined();
    expect(cleaned['$schema']).toBeUndefined();
    expect((cleaned['properties'] as Record<string, Record<string, unknown>>)['cmd']?.['default']).toBeUndefined();

    const asset: MediaAssetRef = {
      assetId: 'asset_1',
      kind: 'image',
      mimeType: 'image/png',
      localPath: '/tmp/shot.png',
      sha256: 'a'.repeat(64),
      sizeBytes: 1024,
      providerRefs: {
        geminiFileUri: 'https://generativelanguage.googleapis.com/v1beta/files/expired',
        geminiExpiresAtMs: 1000,
      },
    };

    const res = await resolveMediaAssetForTarget(
      asset,
      'gemini',
      {
        uploadForGemini: async () => ({
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/fresh',
          expiresAtMs: 999999,
        }),
      },
      5000,
    );
    expect(res.refreshed).toBe(true);
    expect(res.ref).toContain('/files/fresh');
  });
});
