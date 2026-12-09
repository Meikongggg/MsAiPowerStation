import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bootstrapPowerStation } from '../src/index.js';
import { InMemoryKeychainBackend } from '../src/storage/keychain.js';

const tempDirs: string[] = [];
afterEach(() => { while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true }); });

describe('Phase 4 approval and DingTalk diagnostic integration', () => {
  it('keeps skill draft off disk until approved, commits once, and answers /diag without LLM', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-p4-fixes-'));
    tempDirs.push(home);
    const station = await bootstrapPowerStation({ hubHome: home, keychainBackend: new InMemoryKeychainBackend(), disableLiveDingTalkStream: true, startHttpServers: false });
    try {
      const markdown = '---\nname: review-sop\ndescription: Review checklist\nscope: global\nrisk_tier: tier1\n---\nReview tests and risks';
      const res = await station.adminApp.app.request('http://127.0.0.1:4789/api/admin/v1/skills/drafts', {
        method: 'POST', headers: { host: '127.0.0.1:4789', origin: 'http://127.0.0.1:4789', 'x-hub-csrf': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'global', name: 'review-sop', markdown }),
      });
      expect(res.status).toBe(201);
      const { data } = await res.json() as { data: { approvalId: string; runId: string; diff: string } };
      expect(data.diff).toContain('+name: review-sop');
      const filePath = path.join(home, 'skills/global/review-sop/SKILL.md');
      expect(fs.existsSync(filePath)).toBe(false);
      const toolBundle = station.kernel.ctx.registry.getToolBundle('tools-core');
      expect((await toolBundle!.executeTool('load_skill', { name: 'review-sop' }, { sessionId: 'chat:main', runId: data.runId })).isError).toBe(true);
      await station.approvalService.decide({ approvalId: data.approvalId, decision: 'approve', source: 'web_console', operatorId: 'local_admin' });
      expect(fs.readFileSync(filePath, 'utf8')).toBe(markdown);
      expect((await toolBundle!.executeTool('load_skill', { name: 'review-sop' }, { sessionId: 'chat:main', runId: data.runId })).content).toContain('Review tests and risks');
      expect(station.kernel.ctx.daos.approvals.getById(data.approvalId)?.status).toBe('EXECUTED');
      await expect(station.approvalService.decide({ approvalId: data.approvalId, decision: 'approve', source: 'web_console', operatorId: 'local_admin' })).rejects.toThrow();

      const historyRes = await station.adminApp.app.request('http://127.0.0.1:4789/api/admin/v1/skills/global/review-sop/history', { headers: { host: '127.0.0.1:4789' } });
      const historyBody = await historyRes.json() as { data: { history: Array<{ sha: string }> } };
      const firstSha = historyBody.data.history[0]!.sha;
      const revised = markdown.replace('Review tests and risks', 'Review tests, risks, and rollout');
      const reviseRes = await station.adminApp.app.request('http://127.0.0.1:4789/api/admin/v1/skills/drafts', {
        method: 'POST', headers: { host: '127.0.0.1:4789', origin: 'http://127.0.0.1:4789', 'x-hub-csrf': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'global', name: 'review-sop', markdown: revised }),
      });
      const reviseData = await reviseRes.json() as { data: { approvalId: string } };
      await station.approvalService.decide({ approvalId: reviseData.data.approvalId, decision: 'approve', source: 'web_console', operatorId: 'local_admin' });
      expect(fs.readFileSync(filePath, 'utf8')).toBe(revised);
      const rollbackRes = await station.adminApp.app.request('http://127.0.0.1:4789/api/admin/v1/skills/global/review-sop/rollback', {
        method: 'POST', headers: { host: '127.0.0.1:4789', origin: 'http://127.0.0.1:4789', 'x-hub-csrf': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ commitSha: firstSha }),
      });
      const rollbackData = await rollbackRes.json() as { data: { approvalId: string } };
      expect(fs.readFileSync(filePath, 'utf8')).toBe(revised);
      await station.approvalService.decide({ approvalId: rollbackData.data.approvalId, decision: 'approve', source: 'web_console', operatorId: 'local_admin' });
      expect(fs.readFileSync(filePath, 'utf8')).toBe(markdown);

      const rejected = await station.adminApp.app.request('http://127.0.0.1:4789/api/admin/v1/skills/drafts', {
        method: 'POST', headers: { host: '127.0.0.1:4789', origin: 'http://127.0.0.1:4789', 'x-hub-csrf': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'global', name: 'rejected-sop', markdown: markdown.replaceAll('review-sop', 'rejected-sop') }),
      });
      const rejectedData = await rejected.json() as { data: { approvalId: string } };
      await station.approvalService.decide({ approvalId: rejectedData.data.approvalId, decision: 'reject', source: 'web_console', operatorId: 'local_admin' });
      expect(fs.existsSync(path.join(home, 'skills/global/rejected-sop/SKILL.md'))).toBe(false);

      const tamperRes = await station.adminApp.app.request('http://127.0.0.1:4789/api/admin/v1/skills/drafts', {
        method: 'POST', headers: { host: '127.0.0.1:4789', origin: 'http://127.0.0.1:4789', 'x-hub-csrf': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'global', name: 'tamper-sop', markdown: markdown.replaceAll('review-sop', 'tamper-sop') }),
      });
      const tamperData = await tamperRes.json() as { data: { approvalId: string; runId: string } };
      station.kernel.ctx.daos.systemKv.setJson(`skill:draft:${tamperData.data.runId}`, { kind: 'commit', scope: 'global', name: 'tamper-sop', markdown: 'changed after approval', baseSha256: 'invalid' });
      await station.approvalService.decide({ approvalId: tamperData.data.approvalId, decision: 'approve', source: 'web_console', operatorId: 'local_admin' });
      expect(station.kernel.ctx.daos.approvals.getById(tamperData.data.approvalId)?.status).toBe('FAILED');
      expect(fs.existsSync(path.join(home, 'skills/global/tamper-sop/SKILL.md'))).toBe(false);

      const dryCron = await station.adminApp.app.request('http://127.0.0.1:4789/api/admin/v1/cron/maintenance:sqlite-backup/trigger', {
        method: 'POST', headers: { host: '127.0.0.1:4789', origin: 'http://127.0.0.1:4789', 'x-hub-csrf': '1', 'content-type': 'application/json' },
        body: JSON.stringify({ dryRun: true }),
      });
      expect(dryCron.status).toBe(200);
      expect(fs.readdirSync(path.join(home, 'backups'))).toHaveLength(0);

      const { parsed, etag } = station.kernel.ctx.configBus.readRaw('hub');
      const hubCfg = parsed as ReturnType<typeof station.kernel.ctx.configBus.getHubConfig>;
      hubCfg.owner_identities.dingtalk = ['owner_1'];
      await station.kernel.ctx.configBus.writeRaw({ domain: 'hub', content: YAML.stringify(hubCfg), expectedEtag: etag });
      const rendered = vi.spyOn(station.dingTalkModule, 'renderStreamUpdate').mockResolvedValue({});
      const inbound = (text: string) => ({ conversationType: '1', conversationId: 'dm', senderStaffId: 'owner_1', msgId: `msg_${text}`, text: { content: text } }) as Parameters<typeof station.dingTalkModule.handleRawRobotMessage>[0];
      await station.dingTalkModule.handleRawRobotMessage(inbound('/diag last'));
      expect(rendered).toHaveBeenCalledTimes(1);
      expect(rendered.mock.calls[0]?.[1].contentMarkdown).toContain('快速诊断报告');
      await station.dingTalkModule.handleRawRobotMessage(inbound('/diag #999'));
      expect(rendered.mock.calls[1]?.[1].contentMarkdown).toContain('未找到会话');
      await station.dingTalkModule.handleRawRobotMessage(inbound('/skill create daily-check 每天检查任务状态'));
      expect(rendered.mock.calls[2]?.[1].contentMarkdown).toContain('审批');
      expect(fs.existsSync(path.join(home, 'skills/global/daily-check/SKILL.md'))).toBe(false);
      const beforeDenied = rendered.mock.calls.length;
      await station.dingTalkModule.handleRawRobotMessage({ ...inbound('/diag last'), senderStaffId: 'intruder' });
      expect(rendered.mock.calls).toHaveLength(beforeDenied);
    } finally {
      await station.shutdown('test done');
    }
  }, 15_000);
});
