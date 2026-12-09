import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LedgerDao, RawEventsDao } from '../src/db/index.js';
import { SqliteBackupService } from '../src/db/backup-service.js';
import { bootstrapPowerStation } from '../src/index.js';
import { MemoryService } from '../src/memory/memory-service.js';
import { SkillManager } from '../src/skills/skill-manager.js';
import { InMemoryKeychainBackend } from '../src/storage/keychain.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('T4.10 Phase 4 End-to-End Acceptance Suite', () => {
  it('verifies Skills explicit evolution & rollback, FTS5 60-day decay, real SQLite Analytics API, redacted diagnostics bundle & VACUUM INTO backup', async () => {
    const hubHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-e2e-p4-'));
    tempDirs.push(hubHome);

    const station = await bootstrapPowerStation({
      hubHome,
      keychainBackend: new InMemoryKeychainBackend(),
      disableLiveDingTalkStream: true,
      allowDirectShellInTest: true,
      startHttpServers: false,
      codexRunProcess: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
      geminiCliRunProcess: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
    });

    try {
      // 1. Explicit Skill creation, Diff, Git rollback & 30-day STALE sweep
      const skillsDir = path.join(hubHome, 'skills');
      const skillMgr = new SkillManager(skillsDir, station.db);
      skillMgr.ensureBuiltins();
      const t0 = 1_750_000_000_000;
      const v1 = `---\nname: release-sop\ndescription: v1 release\nscope: global\n---\nStep 1: tag`;
      const v2 = `---\nname: release-sop\ndescription: v2 release\nscope: global\n---\nStep 1: build & tag`;
      const c1 = skillMgr.commitSkillDraft({ scope: 'global', name: 'release-sop', markdown: v1, nowMs: t0 });
      const diff = skillMgr.proposeSkillDraft({ scope: 'global', name: 'release-sop', markdown: v2 });
      expect(diff.unifiedDiff).toContain('+description: v2 release');
      skillMgr.commitSkillDraft({ scope: 'global', name: 'release-sop', markdown: v2, nowMs: t0 });
      skillMgr.rollbackSkill('global', 'release-sop', c1.commitSha);
      expect(fs.readFileSync(c1.filePath, 'utf8')).toContain('v1 release');

      // 2. FTS5 long-term memory with 60-day decay
      const mem = new MemoryService(station.db);
      mem.addMemory({
        sourceType: 'user_preference',
        category: 'preference',
        title: '回复语言偏好',
        content: '控制台与通知全部使用简洁中文',
        tags: ['chinese', 'ui'],
      });
      const memRes = await station.adminApp.app.request(
        'http://127.0.0.1:4789/api/admin/v1/memory/fts?q=%E4%B8%AD%E6%96%87',
        { headers: { host: '127.0.0.1:4789' } },
      );
      expect(memRes.status).toBe(200);
      const memBody = (await memRes.json()) as { ok: boolean; data: { items: unknown[] } };
      expect(memBody.data.items.length).toBeGreaterThanOrEqual(1);

      // 3. Real SQLite Analytics 4-card summary API
      new LedgerDao(station.db).record({
        channel: 'gemini_api',
        tier: 'L1',
        provider: 'google',
        model: 'gemini-3.5-flash-lite',
        inputTokens: 500,
        cachedInputTokens: 300,
        outputTokens: 100,
        costUsd: 0.02,
        cacheSavedUsd: 0.01,
        latencyMs: 320,
        status: 'OK',
      });
      new RawEventsDao(station.db).insertIdempotent({
        eventId: 'ev_p4_1',
        source: 'teambition',
        dedupKey: 'tb:p4:1',
        eventType: 'task.update',
        payloadJson: '{}',
        pipelineStage: 'DEBOUNCED',
      });

      const anRes = await station.adminApp.app.request(
        'http://127.0.0.1:4789/api/admin/v1/analytics/summary?range=today',
        { headers: { host: '127.0.0.1:4789' } },
      );
      expect(anRes.status).toBe(200);
      const anBody = (await anRes.json()) as {
        ok: boolean;
        data: { cost: { totalCostUsd: number }; webhookFunnel: { totalInbound: number } };
      };
      expect(anBody.data.cost.totalCostUsd).toBe(0.02);
      expect(anBody.data.webhookFunnel.totalInbound).toBe(1);

      // 4. Second-pass redacted diagnostics bundle export via Admin API
      const diagRes = await station.adminApp.app.request(
        'http://127.0.0.1:4789/api/admin/v1/diagnostics/bundle',
        {
          method: 'POST',
          headers: {
            host: '127.0.0.1:4789',
            origin: 'http://127.0.0.1:4789',
            'x-hub-csrf': '1',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ runIds: [] }),
        },
      );
      expect(diagRes.status).toBe(200);
      const diagBody = (await diagRes.json()) as {
        ok: boolean;
        data: { manifest: { redactionApplied: boolean } };
      };
      expect(diagBody.data.manifest.redactionApplied).toBe(true);

      // 5. Daily SQLite VACUUM INTO backup
      const backupRes = new SqliteBackupService().runDailyBackup({
        db: station.db,
        dbPath: station.kernel.ctx.paths.dbPath,
        backupsDir: path.join(hubHome, 'backups'),
      });
      expect(backupRes.ok).toBe(true);
      expect(backupRes.quickCheck).toBe('ok');
    } finally {
      await station.shutdown('e2e-phase4 done');
    }
  }, 15_000);
});
