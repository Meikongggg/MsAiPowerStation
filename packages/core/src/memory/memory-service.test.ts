import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openHubDatabase, runMigrations } from '../db/index.js';
import { computeSixtyDayDecay, MemoryService } from './memory-service.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T4.1 FTS5 long-term memory & 60-day decay engine', () => {
  it('ranks newer memories higher via 60-day decay, rejects unapproved source types, and supports deletion', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-mem-test-'));
    tempDirs.push(dir);
    const db = openHubDatabase(path.join(dir, 'hub.db'));
    runMigrations(db);
    const svc = new MemoryService(db);

    const now = 1_750_000_000_000;
    const sixtyDaysAgo = now - 60 * 24 * 3600 * 1000;
    expect(computeSixtyDayDecay(sixtyDaysAgo, now)).toBeCloseTo(0.5, 2);

    // Reject raw chat noise source_type
    expect(() =>
      svc.addMemory({
        sourceType: 'random_chat',
        title: 'noise',
        content: 'hello',
      }),
    ).toThrow(/Rejected memory entry/);

    const oldEntry = svc.addMemory({
      scope: 'global',
      sourceType: 'verified_root_cause',
      category: 'pitfall',
      title: 'SQLite WAL busy timeout',
      content: 'Always configure busy_timeout=5000 for SQLite WAL concurrency',
      tags: ['sqlite', 'wal'],
      nowMs: sixtyDaysAgo,
    });

    const freshEntry = svc.addMemory({
      scope: 'global',
      sourceType: 'architecture_constraint',
      category: 'convention',
      title: 'SQLite WAL backup constraint',
      content: 'Use VACUUM INTO for lock-free SQLite WAL snapshots',
      tags: ['sqlite', 'wal', 'backup'],
      nowMs: now,
    });

    const results = svc.search('SQLite WAL', { nowMs: now });
    expect(results).toHaveLength(2);
    expect(results[0]?.id).toBe(freshEntry.id);
    expect(results[1]?.id).toBe(oldEntry.id);
    expect(results[0]!.effectiveDecayWeight).toBeGreaterThan(results[1]!.effectiveDecayWeight);

    // Delete old entry and verify FTS index updated via trigger
    expect(svc.deleteById(oldEntry.id)).toBe(true);
    const afterDelete = svc.search('SQLite WAL', { nowMs: now });
    expect(afterDelete).toHaveLength(1);
    expect(afterDelete[0]?.id).toBe(freshEntry.id);

    db.close();
  });
});
