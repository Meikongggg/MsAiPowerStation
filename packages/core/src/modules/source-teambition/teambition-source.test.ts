import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openHubDatabase, runMigrations, SystemKvDao } from '../../db/index.js';
import { AGENT_HUB_SIGNATURE_SUFFIX, TeambitionAntiLoopGuard } from './anti-loop.js';
import { TeambitionDebouncer } from './debouncer.js';
import { TeambitionDictionaryCache } from './dictionary-cache.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T3.7 source-teambition debouncer, dictionary cache & anti-loop', () => {
  it('folds 3 field edits (A->B->C and A->B->A), merges subtask into parent, and restores buckets across restart', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-tb-debounce-'));
    tempDirs.push(dir);
    const db = openHubDatabase(path.join(dir, 'hub.db'));
    runMigrations(db);
    const kvDao = new SystemKvDao(db);

    const t0 = 1_700_000_000_000;
    const debouncer1 = new TeambitionDebouncer({ kvDao });

    // Edit 1: status todo -> doing
    debouncer1.ingest({
      eventId: 'ev1',
      taskId: 'sub-99',
      parentTaskId: 'task-1',
      eventType: 'task.update',
      field: 'status',
      oldValue: 'todo',
      newValue: 'doing',
      tsMs: t0,
    });
    // Edit 2: status doing -> review (folds to todo -> review)
    debouncer1.ingest({
      eventId: 'ev2',
      taskId: 'task-1',
      eventType: 'task.update',
      field: 'status',
      oldValue: 'doing',
      newValue: 'review',
      tsMs: t0 + 5_000,
    });
    // Edit 3: priority P2 -> P1 -> P2 (cancels out) + comment
    debouncer1.ingest({
      eventId: 'ev3',
      taskId: 'task-1',
      eventType: 'task.update',
      field: 'priority',
      oldValue: 'P2',
      newValue: 'P1',
      tsMs: t0 + 6_000,
    });
    debouncer1.ingest({
      eventId: 'ev4',
      taskId: 'task-1',
      eventType: 'task.update',
      field: 'priority',
      oldValue: 'P1',
      newValue: 'P2',
      commentText: '请帮忙排查登录接口报错',
      tsMs: t0 + 7_000,
    });

    // Simulate process restart: new debouncer restores persisted bucket from SQLite
    const debouncer2 = new TeambitionDebouncer({ kvDao });
    expect(debouncer2.getPendingCount()).toBe(1);

    // Not due yet at t0 + 20s
    expect(debouncer2.flushDue(t0 + 20_000)).toHaveLength(0);

    // Due at t0 + 7s + 35s
    const flushed = debouncer2.flushDue(t0 + 45_000);
    expect(flushed).toHaveLength(1);
    const agg = flushed[0]!;
    expect(agg.bucketKey).toBe('tb:task:task-1');
    expect(agg.eventIds).toEqual(['ev1', 'ev2', 'ev3', 'ev4']);
    expect(agg.fieldChanges).toEqual([{ field: 'status', from: 'todo', to: 'review' }]);
    expect(agg.comments).toEqual(['请帮忙排查登录接口报错']);
    expect(debouncer2.getPendingCount()).toBe(0);

    db.close();
  });

  it('allows owner handwritten comments while blocking Agent self-echoes via hash + signature suffix', () => {
    const guard = new TeambitionAntiLoopGuard(120_000);
    const t0 = 1_700_000_000_000;

    // Owner writes a comment manually on Teambition web -> MUST NOT be blocked
    expect(guard.isSelfEcho('task-1', '我自己补充一下复现步骤', t0)).toBe(false);

    // Agent records outbound write -> matched by content hash
    guard.recordOutboundWrite('task-1', '已定位根因并提交修复 PR', t0);
    expect(guard.isSelfEcho('task-1', '已定位根因并提交修复 PR', t0 + 5_000)).toBe(true);

    // Agent signature suffix -> always blocked even without hash match
    expect(
      guard.isSelfEcho('task-2', `排查完成 ${AGENT_HUB_SIGNATURE_SUFFIX}`, t0 + 5_000),
    ).toBe(true);
  });

  it('caches ObjectId translations with Singleflight and negative-caches failures', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-tb-dict-'));
    tempDirs.push(dir);
    const db = openHubDatabase(path.join(dir, 'hub.db'));
    runMigrations(db);

    const cache = new TeambitionDictionaryCache(db, {
      selfUserIds: ['u-self-1'],
      projectRepoMap: { 'proj-1': 'trade-core' },
    });

    let fetchCalls = 0;
    const [r1, r2] = await Promise.all([
      cache.resolve('user', 'u-self-1', async () => {
        fetchCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return { name: '张三' };
      }),
      cache.resolve('user', 'u-self-1', async () => {
        fetchCalls += 1;
        return { name: '张三' };
      }),
    ]);

    expect(fetchCalls).toBe(1);
    expect(r1.name).toBe('张三');
    expect(r1.isSelf).toBe(true);
    expect(r2.name).toBe('张三');

    // Failure -> negative cache fallback
    const missing = await cache.resolve('stage', 'st-404', async () => {
      throw new Error('network error');
    });
    expect(missing.name).toBe('unknown(st-404)');
    expect(missing.isNegative).toBe(true);

    db.close();
  });
});
