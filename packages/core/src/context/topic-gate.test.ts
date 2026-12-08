import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openHubDatabase, runMigrations, SessionsDao, type SqliteDb } from '../db/index.js';
import { listActiveSessionsSummary, readSessionSnapshot } from './session-bridge-tools.js';
import { evaluateTopicGate, mergeMistakenTopicSwitch } from './topic-gate.js';

describe('T2.9 Continuity-biased Topic Gate & Cross-Session Read Bridge', () => {
  let tmpDir: string;
  let db: SqliteDb;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msai-t29-'));
    db = openHubDatabase(path.join(tmpDir, 'hub.db'));
    runMigrations(db);
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('skips L1 for short (<15 char) follow-ups within 15min and switches only when confidence > 0.85', async () => {
    let l1Calls = 0;
    const t0 = 1_700_000_000_000;

    // 10-char follow-up 3 min later -> skip L1, force CONTINUE
    const shortRes = await evaluateTopicGate({
      userText: '按第 2 点改下再跑测试',
      currentSessionId: 'task:2',
      lastTurnAtMs: t0,
      nowMs: t0 + 3 * 60_000,
      classifyWithL1: async () => {
        l1Calls += 1;
        return { decision: 'NEW_TASK', confidence: 0.99 };
      },
    });
    expect(shortRes.decision).toBe('CONTINUE');
    expect(shortRes.skippedL1).toBe(true);
    expect(l1Calls).toBe(0);

    // Long distinct topic with confidence 0.92 -> NEW_TASK with previousSessionId
    const switchRes = await evaluateTopicGate({
      userText: '帮我起草一份下周 Q4 团队复盘 PPT 大纲与详细时间分配方案',
      currentSessionId: 'task:2',
      lastTurnAtMs: t0,
      nowMs: t0 + 3 * 60_000,
      classifyWithL1: async () => {
        l1Calls += 1;
        return { decision: 'NEW_TASK', confidence: 0.92, targetSessionId: 'task:3', suggestedTitle: 'Q4 复盘 PPT' };
      },
    });
    expect(switchRes.decision).toBe('NEW_TASK');
    expect(switchRes.previousSessionId).toBe('task:2');
    expect(l1Calls).toBe(1);

    // Low confidence (0.70 <= 0.85) -> stay CONTINUE
    const lowConf = await evaluateTopicGate({
      userText: '顺便看下这个接口的文档说明是不是需要同步更新一下',
      currentSessionId: 'task:2',
      lastTurnAtMs: t0,
      nowMs: t0 + 3 * 60_000,
      classifyWithL1: async () => ({ decision: 'NEW_TASK', confidence: 0.7 }),
    });
    expect(lowConf.decision).toBe('CONTINUE');
  });

  it('merges mistaken switch back to previous session and reads cross-session snapshot non-blockingly', () => {
    const dao = new SessionsDao(db);
    dao.upsertSession({
      sessionId: 'task:2',
      shortId: 2,
      sessionKey: 'task:2',
      scopeType: 'task',
      title: 'Fix Login Bug',
      status: 'PAUSED',
    });
    dao.upsertSession({
      sessionId: 'task:3',
      shortId: 3,
      sessionKey: 'task:3',
      scopeType: 'task',
      title: 'Mistaken New',
      status: 'ACTIVE',
    });
    dao.appendMessage({
      sessionId: 'task:3',
      role: 'user',
      blocks: [{ type: 'text', text: '误切题的追问' }],
    });

    const merged = mergeMistakenTopicSwitch(dao, 'task:3', 'task:2');
    expect(merged.mergedMessages).toBe(1);
    expect(dao.getById('task:2')?.status).toBe('ACTIVE');
    expect(dao.getById('task:3')?.status).toBe('ARCHIVED');

    const activeList = listActiveSessionsSummary(dao, new Set(['task:2']));
    expect(activeList.some((s) => s.shortIdLabel === '#2' && s.isLiveRunning)).toBe(true);

    const snap = readSessionSnapshot(dao, new Set(['task:2']), '#2', 'state');
    expect(snap.isLiveSnapshot).toBe(true);
    expect(snap.summaryText).toContain('Fix Login Bug');
  });
});
