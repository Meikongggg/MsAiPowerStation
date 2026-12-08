import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapPowerStation } from '../src/index.js';
import { InMemoryKeychainBackend } from '../src/storage/keychain.js';

describe('T2.12 Phase 2 End-to-End Acceptance Suite', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msai-e2e-p2-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('routes L2 to Codex CLI ($0), fails over on 429 to Gemini CLI seamlessly, handles /model & /cost', async () => {
    const kcBackend = new InMemoryKeychainBackend();
    kcBackend.set('com.agent-hub.secrets', 'dingtalk.client_secret', 'dt_secret_p2_e2e');

    let codexCalls = 0;
    let geminiCliCalls = 0;
    const dtPayloads: string[] = [];

    const mockDingTalkFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1.0/oauth2/accessToken')) {
        return new Response(JSON.stringify({ accessToken: 'tok_p2', expireIn: 7200 }), { status: 200 });
      }
      if (init?.body) {
        dtPayloads.push(String(init.body));
      }
      return new Response(JSON.stringify({ processQueryKey: 'pqk_p2' }), { status: 200 });
    };

    const station = await bootstrapPowerStation({
      hubHome: tmpDir,
      keychainBackend: kcBackend,
      disableLiveDingTalkStream: true,
      startHttpServers: false,
      dingTalkFetch: mockDingTalkFetch,
      codexRunProcess: async (opts) => {
        codexCalls += 1;
        if (codexCalls === 1) {
          opts.onChunk?.('Codex Pro first reply');
          return {
            exitCode: 0,
            stdout: 'Codex Pro first reply',
            stderr: '',
            timedOut: null,
            aborted: false,
            rateLimited: false,
          };
        }
        return {
          exitCode: 1,
          stdout: '',
          stderr: '429 usage limit exceeded',
          timedOut: null,
          aborted: false,
          rateLimited: true,
        };
      },
      geminiCliRunProcess: async (opts) => {
        geminiCliCalls += 1;
        opts.onChunk?.('Gemini Pro failover reply');
        return {
          exitCode: 0,
          stdout: 'Gemini Pro failover reply',
          stderr: '',
          timedOut: null,
          aborted: false,
          rateLimited: false,
        };
      },
    });

    try {
      // 1. First turn: hits Codex CLI ($0)
      await station.dingTalkModule.handleRawRobotMessage({
        msgId: 'p2_msg_1',
        conversationId: 'conv_p2',
        conversationType: '1',
        senderStaffId: 'owner_1',
        msgtype: 'text',
        text: { content: '帮我分析下登录模块' },
      });
      expect(codexCalls).toBe(1);
      expect(geminiCliCalls).toBe(0);

      // 2. Second turn: Codex hits 429 -> seamless horizontal failover to Gemini CLI
      await station.dingTalkModule.handleRawRobotMessage({
        msgId: 'p2_msg_2',
        conversationId: 'conv_p2',
        conversationType: '1',
        senderStaffId: 'owner_1',
        msgtype: 'text',
        text: { content: '继续修复这个问题' },
      });
      expect(codexCalls).toBe(2);
      expect(geminiCliCalls).toBe(1);

      // 3. /model hot switch updates session model_override
      await station.dingTalkModule.handleRawRobotMessage({
        msgId: 'p2_msg_3',
        conversationId: 'conv_p2',
        conversationType: '1',
        senderStaffId: 'owner_1',
        msgtype: 'text',
        text: { content: '/model gemini_cli:auto' },
      });
      expect(station.kernel.ctx.daos.sessions.getById('chat:main')?.model_override).toBe('gemini_cli:auto');

      // 4. /cost renders dual Pro CLI quota & API ledger summary
      await station.dingTalkModule.handleRawRobotMessage({
        msgId: 'p2_msg_4',
        conversationId: 'conv_p2',
        conversationType: '1',
        senderStaffId: 'owner_1',
        msgtype: 'text',
        text: { content: '/cost' },
      });

      const quota = await station.modelGateway.getQuotaSnapshot();
      expect(quota.cli.codex.status).toBe('COOLDOWN');
      expect(quota.cli.codex.usedIn5hWindow).toBe(1);
      expect(quota.cli.gemini.status).toBe('READY');
      expect(quota.cli.gemini.usedToday).toBe(1);
      expect(quota.api.todayCostUsd).toBe(0);
      expect(dtPayloads.length).toBeGreaterThanOrEqual(4);
    } finally {
      await station.shutdown('test_done');
    }
  });
});
