import { describe, expect, it } from 'vitest';
import type { ToolDefinitionSpec } from '@powerstation/shared';
import { SixLayerPromptAssembler } from './prompt-assembler.js';
import { StickyRoutingCache } from './sticky-router.js';

describe('T2.6 SixLayerPromptAssembler & StickyRoutingCache', () => {
  it('keeps L0-L2 cold prefix SHA-256 byte-identical across 5 turns even when volatile tail changes and USER.md updates', () => {
    const assembler = new SixLayerPromptAssembler();
    let liveUserProfile = 'Senior engineer, concise Chinese.';

    const tools: ToolDefinitionSpec[] = [
      { name: 'run_shell', description: 'Run shell', inputJsonSchema: { type: 'object' } },
      { name: 'read_file', description: 'Read file', inputJsonSchema: { type: 'object' } },
    ];

    const hashes: string[] = [];
    for (let turn = 1; turn <= 5; turn++) {
      if (turn === 3) {
        // Simulate hot edit of USER.md mid-session; running session must keep frozen L2
        liveUserProfile = 'CHANGED PROFILE SHOULD NOT BREAK CACHE';
      }
      const l2 = assembler.freezeL2ForSession('chat:main', () => ({
        userProfileSummary: liveUserProfile,
        activeSkills: [
          { name: 'z-skill', description: 'Z' },
          { name: 'a-skill', description: 'A' },
        ],
      }));

      const assembled = assembler.assemble({
        sessionId: 'chat:main',
        l0SystemPrompt: 'You are MsAiPowerStation.',
        tools: turn % 2 === 0 ? [...tools].reverse() : tools,
        l2Snapshot: l2,
        recentMessages: [],
        volatileMeta: {
          nowIso: `2026-12-08T16:0${turn}:00Z`,
          budgetHint: `turn=${turn}`,
        },
        latestUserText: `Turn ${turn} prompt`,
      });

      hashes.push(assembled.coldPrefixSha256);
      expect(assembled.tools[0]?.name).toBe('read_file');
      expect(assembled.volatileTailText).toContain(`2026-12-08T16:0${turn}:00Z`);
    }

    expect(new Set(hashes).size).toBe(1);
  });

  it('pins and expires sticky routing bindings within cache window', () => {
    const sticky = new StickyRoutingCache(5 * 60_000);
    const t0 = 1_700_000_000_000;
    sticky.pin('chat:main', 'gemini_api', 'gemini-3.8-flash', 'L2', t0);

    expect(sticky.getSticky('chat:main', 'L2', t0 + 60_000)?.modelId).toBe('gemini-3.8-flash');
    expect(sticky.getSticky('chat:main', 'L3', t0 + 60_000)).toBeUndefined();
    expect(sticky.getSticky('chat:main', 'L2', t0 + 6 * 60_000)).toBeUndefined();
  });
});
