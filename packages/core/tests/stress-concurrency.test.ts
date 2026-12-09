import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LedgerDao, openHubDatabase, RawEventsDao, runMigrations, SessionsDao } from '../src/db/index.js';
import { CronHeartbeatScheduler } from '../src/scheduler/cron-heartbeat.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T4.9 launchd Aqua template & 4-way concurrent routing stress test', () => {
  it('validates launchd plist template enforces LimitLoadToSessionType=Aqua and KeepAlive', () => {
    const plistPath = path.resolve(
      process.cwd(),
      'scripts/launchd/com.agent-hub.powerstation.plist.template',
    );
    const content = fs.readFileSync(plistPath, 'utf8');
    expect(content).toContain('<key>LimitLoadToSessionType</key>');
    expect(content).toContain('<string>Aqua</string>');
    expect(content).toContain('<key>KeepAlive</key>');
    expect(content).toContain('com.agent-hub.powerstation');
  });

  it('runs 2 webhook tasks + 1 daily chat + 1 cron patrol concurrently with 100% session isolation and zero SQLite lock errors', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-stress-test-'));
    tempDirs.push(dir);
    const db = openHubDatabase(path.join(dir, 'hub.db'));
    runMigrations(db);

    const sessions = new SessionsDao(db);
    const rawEvents = new RawEventsDao(db);
    const ledger = new LedgerDao(db);
    const scheduler = new CronHeartbeatScheduler(db);
    scheduler.upsertJob({
      jobId: 'patrol-1',
      name: '并发巡检',
      jobType: 'heartbeat',
      cronExpr: '*/30 * * * *',
      promptOrCheck: 'check health',
      enabled: true,
    });

    const runWebhookTask = async (idx: number) => {
      const sessionId = `sess-wh-${idx}`;
      const runId = `run-wh-${idx}`;
      sessions.upsertSession({
        sessionId,
        shortId: idx,
        sessionKey: `github:pr:${idx}`,
        scopeType: 'task',
        title: `Webhook PR #${idx}`,
      });
      sessions.createTaskRun({ runId, sessionId, triggerSource: 'webhook' });
      for (let i = 0; i < 10; i += 1) {
        rawEvents.insertIdempotent({
          eventId: `ev_${idx}_${i}`,
          source: 'github',
          dedupKey: `gh:${idx}:${i}`,
          eventType: 'pull_request',
          payloadJson: JSON.stringify({ pr: idx, seq: i }),
          pipelineStage: 'DISPATCHED',
        });
        sessions.appendMessage({
          sessionId,
          runId,
          role: 'user',
          blocks: [{ type: 'text', text: `PR-${idx}-msg-${i}` }],
          tokenEstimate: 10,
        });
        ledger.record({
          runId,
          sessionId,
          channel: 'codex_cli',
          tier: 'L2',
          provider: 'openai',
          model: 'codex-pro',
          inputTokens: 100,
          outputTokens: 50,
          costUsd: 0,
          latencyMs: 120,
          status: 'OK',
        });
        await new Promise((r) => setTimeout(r, 2));
      }
      sessions.updateTaskRunStatus(runId, 'COMPLETED');
      return sessionId;
    };

    const runDailyChat = async () => {
      const sessionId = 'sess-daily-chat';
      const runId = 'run-daily-chat';
      sessions.upsertSession({
        sessionId,
        shortId: 99,
        sessionKey: 'chat:main',
        scopeType: 'global',
        title: '日常对话',
      });
      sessions.createTaskRun({ runId, sessionId, triggerSource: 'dingtalk_chat' });
      for (let i = 0; i < 10; i += 1) {
        sessions.appendMessage({
          sessionId,
          runId,
          role: 'user',
          blocks: [{ type: 'text', text: `CHAT-msg-${i}` }],
          tokenEstimate: 8,
        });
        await new Promise((r) => setTimeout(r, 2));
      }
      sessions.updateTaskRunStatus(runId, 'COMPLETED');
      return sessionId;
    };

    const runCron = async () => {
      const res = await scheduler.triggerJob('patrol-1');
      expect(res.executed).toBe(true);
      expect(res.status).toBe('OK');
      return res.jobId;
    };

    const [s1, s2, sChat, cronId] = await Promise.all([
      runWebhookTask(1),
      runWebhookTask(2),
      runDailyChat(),
      runCron(),
    ]);

    expect(cronId).toBe('patrol-1');

    // Verify 100% session isolation (zero cross-talk between messages)
    const m1 = sessions.listActiveMessages(s1);
    const m2 = sessions.listActiveMessages(s2);
    const mChat = sessions.listActiveMessages(sChat);
    expect(m1).toHaveLength(10);
    expect(m2).toHaveLength(10);
    expect(mChat).toHaveLength(10);
    expect(m1.every((m) => m.blocks_json.includes('PR-1-msg-'))).toBe(true);
    expect(m2.every((m) => m.blocks_json.includes('PR-2-msg-'))).toBe(true);
    expect(mChat.every((m) => m.blocks_json.includes('CHAT-msg-'))).toBe(true);

    db.close();
  });
});
