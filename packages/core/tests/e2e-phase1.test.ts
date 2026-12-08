import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runDoctorChecks } from '../src/cli/doctor.js';
import { bootstrapPowerStation } from '../src/index.js';
import { InMemoryKeychainBackend } from '../src/storage/keychain.js';

function openAiSse(chunks: object[]): Response {
  const encoder = new TextEncoder();
  const lines = chunks.map((c) => `data: ${JSON.stringify(c)}`).concat('data: [DONE]');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(lines.join('\n') + '\n'));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

describe('T1.15 Phase 1 End-to-End Acceptance Suite', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msai-e2e-p1-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('boots full PowerStation, runs DingTalk -> AgentLoop -> Web CAS approval -> config Git rollback -> doctor', async () => {
    const kcBackend = new InMemoryKeychainBackend();
    kcBackend.set('com.agent-hub.secrets', 'openai.api_key', 'sk-proj-e2etestkey1234567890');
    kcBackend.set('com.agent-hub.secrets', 'dingtalk.client_secret', 'dt_secret_e2e_123456');

    const outFile = path.join(tmpDir, 'e2e_written.txt');
    let openAiTurn = 0;
    const mockOpenAiFetch: typeof fetch = async () => {
      openAiTurn += 1;
      if (openAiTurn === 1) {
        return openAiSse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'e2e_c1',
                      function: { name: 'run_shell', arguments: JSON.stringify({ command: `echo e2e_ok > "${outFile}"` }) },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          },
        ]);
      }
      return openAiSse([
        { choices: [{ delta: { content: 'E2E 闭环执行完成！' }, finish_reason: 'stop' }] },
      ]);
    };

    const dtCalls: string[] = [];
    const mockDingTalkFetch: typeof fetch = async (input) => {
      const url = String(input);
      dtCalls.push(url);
      if (url.endsWith('/v1.0/oauth2/accessToken')) {
        return new Response(JSON.stringify({ accessToken: 'tok_e2e', expireIn: 7200 }), { status: 200 });
      }
      return new Response(JSON.stringify({ processQueryKey: 'pqk_e2e' }), { status: 200 });
    };

    const station = await bootstrapPowerStation({
      hubHome: tmpDir,
      keychainBackend: kcBackend,
      disableLiveDingTalkStream: true,
      allowDirectShellInTest: true,
      startHttpServers: false,
      openAiFetch: mockOpenAiFetch,
      dingTalkFetch: mockDingTalkFetch,
      codexRunProcess: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: '429 mocked unavailable in phase1 e2e',
        timedOut: null,
        aborted: false,
        rateLimited: true,
      }),
      geminiCliRunProcess: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: '429 mocked unavailable in phase1 e2e',
        timedOut: null,
        aborted: false,
        rateLimited: true,
      }),
    });

    try {
      const { app, auth } = station.adminApp;

      // 1. Security: evil Origin -> 403
      const evilRes = await app.request('http://127.0.0.1:4789/api/admin/v1/system/kill-switch', {
        method: 'POST',
        headers: { Origin: 'https://evil.com', 'X-Hub-CSRF': '1' },
      });
      expect(evilRes.status).toBe(403);

      // 2. Authenticate via bootstrap token
      const bootRes = await app.request(
        `http://127.0.0.1:4789/auth/bootstrap?token=${auth.bootstrapToken}`,
      );
      const cookie = (bootRes.headers.get('set-cookie') ?? '').split(';')[0]!;

      // 3. Auto-discovered modules endpoint
      const modsRes = await app.request('http://127.0.0.1:4789/api/admin/v1/modules', {
        headers: { Cookie: cookie },
      });
      expect(modsRes.status).toBe(200);
      const modsJson = (await modsRes.json()) as {
        ok: true;
        data: { modules: Array<{ manifest: { id: string } }> };
      };
      const modIds = modsJson.data.modules.map((m) => m.manifest.id);
      expect(modIds).toEqual(
        expect.arrayContaining(['channel-dingtalk', 'model-openai-api', 'model-gemini-api', 'tools-core']),
      );

      // 4. End-to-end DingTalk DM -> AgentLoop -> Tier 1 Approval -> Web Console CAS Approve -> File Written
      const approvalPromise = new Promise<string>((resolve) => {
        station.kernel.ctx.eventBus.on('approval.requested', (intent) => {
          resolve(intent.request.approvalId);
        });
      });

      const dmPromise = station.dingTalkModule.handleRawRobotMessage({
        msgId: 'dt_msg_e2e_1',
        conversationId: 'conv_dm_1',
        conversationType: '1',
        senderStaffId: 'owner_e2e',
        msgtype: 'text',
        text: { content: '帮我写入测试文件' },
      });

      const approvalId = await approvalPromise;
      const decideRes = await app.request(
        `http://127.0.0.1:4789/api/admin/v1/approvals/${approvalId}/decide`,
        {
          method: 'POST',
          headers: {
            Cookie: cookie,
            'Content-Type': 'application/json',
            'X-Hub-CSRF': '1',
          },
          body: JSON.stringify({ decision: 'approve' }),
        },
      );
      expect(decideRes.status).toBe(200);

      await dmPromise;
      expect(fs.readFileSync(outFile, 'utf8').trim()).toBe('e2e_ok');
      expect(dtCalls.some((u) => u.includes('/oToMessages/batchSend'))).toBe(true);

      // 5. Config update -> Git snapshot -> rollback + single-module reload
      const getModels = await app.request('http://127.0.0.1:4789/api/admin/v1/config/models', {
        headers: { Cookie: cookie },
      });
      const m1 = (await getModels.json()) as { ok: true; data: { content: string }; etag: string };

      const put1 = await app.request('http://127.0.0.1:4789/api/admin/v1/config/models', {
        method: 'PUT',
        headers: {
          Cookie: cookie,
          'Content-Type': 'application/json',
          'X-Hub-CSRF': '1',
          'If-Match': m1.etag,
        },
        body: JSON.stringify({ content: m1.data.content + '# snapshot-1\n' }),
      });
      const p1 = (await put1.json()) as { ok: true; data: { commitSha: string }; etag: string };

      await app.request('http://127.0.0.1:4789/api/admin/v1/config/models', {
        method: 'PUT',
        headers: {
          Cookie: cookie,
          'Content-Type': 'application/json',
          'X-Hub-CSRF': '1',
          'If-Match': p1.etag,
        },
        body: JSON.stringify({ content: m1.data.content + '# snapshot-2\n' }),
      });

      const rbRes = await app.request('http://127.0.0.1:4789/api/admin/v1/config/models/rollback', {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'Content-Type': 'application/json',
          'X-Hub-CSRF': '1',
        },
        body: JSON.stringify({ commitSha: p1.data.commitSha }),
      });
      expect(rbRes.status).toBe(200);
      expect(fs.readFileSync(station.kernel.ctx.paths.modelsYaml, 'utf8')).toContain('# snapshot-1');

      const reloadRes = await app.request(
        'http://127.0.0.1:4789/api/admin/v1/modules/channel-dingtalk/reload',
        {
          method: 'POST',
          headers: { Cookie: cookie, 'X-Hub-CSRF': '1' },
        },
      );
      expect(reloadRes.status).toBe(200);

      // 6. hub doctor passes with zero FAILs
      const doctorResults = runDoctorChecks({ hubHome: tmpDir, keychainBackend: kcBackend });
      expect(doctorResults.filter((r) => r.status === 'FAIL')).toHaveLength(0);
    } finally {
      await station.shutdown('e2e_done');
    }
  }, 15_000);
});
