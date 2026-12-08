import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HubError,
  ModelsConfigSchema,
  PolicyConfigSchema,
  ProjectConfigSchema,
} from '@powerstation/shared';
import { ConfigGitSnapshotter } from './config-git.js';
import { deepMergeConfig, mergeProjectWithMonotonicTightening } from './config-merger.js';
import { atomicWriteFile, initDefaultConfigs, readFileWithEtag } from './fs-ssot.js';
import { InMemoryKeychainBackend, KeychainStore } from './keychain.js';
import { HubLogger, runWithLogContext, type StructuredLogRecord } from './logger.js';

describe('T1.3 storage SSOT, config merger, Git snapshot, Keychain & logger', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msai-t13-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('initializes FS-001 directories with strict permissions and supports atomic write + ETag conflict', () => {
    const paths = initDefaultConfigs(tmpDir);
    expect(fs.existsSync(paths.hubYaml)).toBe(true);
    expect(fs.existsSync(paths.policyYaml)).toBe(true);
    expect(fs.existsSync(paths.modelsYaml)).toBe(true);
    expect(fs.existsSync(paths.backupsDir)).toBe(true);
    expect(fs.statSync(paths.root).mode & 0o777).toBe(0o700);
    expect(fs.statSync(paths.sandboxDir).mode & 0o777).toBe(0o755);

    const first = readFileWithEtag(paths.modelsYaml);
    const updated = atomicWriteFile(paths.modelsYaml, first.content + '# comment\n', {
      expectedEtag: first.etag,
    });
    expect(updated.etag).not.toBe(first.etag);

    // Stale ETag must throw 409 CFG_ETAG_CONFLICT
    expect(() =>
      atomicWriteFile(paths.modelsYaml, 'stale', { expectedEtag: first.etag }),
    ).toThrowError(HubError);
  });

  it('enforces four-layer deep merge union-append and Monotonic Tightening', () => {
    const merged = deepMergeConfig(
      { denied_read: ['~/.ssh/**'], normal_arr: ['a'], nested: { x: 1, y: 2 } },
      { denied_read: ['**/certs/**'], normal_arr: ['b'], nested: { y: 3 } },
    );
    expect(merged.denied_read).toEqual(['~/.ssh/**', '**/certs/**']);
    expect(merged.normal_arr).toEqual(['b']);
    expect(merged.nested).toEqual({ x: 1, y: 3 });

    const globalPolicy = PolicyConfigSchema.parse({});
    const globalModels = ModelsConfigSchema.parse({});

    // Valid tightening: worktree_write_tier 0 -> 1, timeout 1800 -> 900, budget 2.0 -> 1.0
    const tightProject = ProjectConfigSchema.parse({
      repo_id: 'trade-core',
      name: 'Trade Core',
      local_repo_path: '~/Workspace/trade-core',
      model: { per_task_budget_limit_usd: 1.0 },
      security_override: {
        worktree_write_tier: 1,
        approval_timeout_seconds: 900,
        extra_denied_read: ['**/certs/**'],
      },
    });
    const eff = mergeProjectWithMonotonicTightening({
      globalPolicy,
      globalModels,
      globalWorktreeWriteTier: 0,
      project: tightProject,
    });
    expect(eff.worktreeWriteTier).toBe(1);
    expect(eff.policy.approval.timeout_seconds).toBe(900);
    expect(eff.policy.paths.denied_read).toContain('**/certs/**');
    expect(eff.perTaskBudgetLimitUsd).toBe(1.0);

    // Illegal relaxation: trying to relax worktree_write_tier 1 -> 0
    const looseProject = ProjectConfigSchema.parse({
      repo_id: 'trade-core',
      name: 'Trade Core',
      local_repo_path: '~/Workspace/trade-core',
      security_override: { worktree_write_tier: 0 },
    });
    expect(() =>
      mergeProjectWithMonotonicTightening({
        globalPolicy,
        globalModels,
        globalWorktreeWriteTier: 1,
        project: looseProject,
      }),
    ).toThrowError(/Monotonic tightening violation/);

    // Illegal budget increase
    const priceyProject = ProjectConfigSchema.parse({
      repo_id: 'trade-core',
      name: 'Trade Core',
      local_repo_path: '~/Workspace/trade-core',
      model: { per_task_budget_limit_usd: 10.0 },
    });
    expect(() =>
      mergeProjectWithMonotonicTightening({
        globalPolicy,
        globalModels,
        project: priceyProject,
      }),
    ).toThrowError(/Monotonic tightening violation/);
  });

  it('creates config/.git snapshots, blocks plaintext secrets, and rolls back cleanly', () => {
    const paths = initDefaultConfigs(tmpDir);
    const snapshotter = new ConfigGitSnapshotter(paths.configDir);
    snapshotter.ensureRepo();

    const v1 = readFileWithEtag(paths.modelsYaml);
    const sha1 = snapshotter.commitSnapshot({
      domain: 'models',
      actor: 'bootstrap',
      etag: v1.etag,
    });

    const v2Text = v1.content + '# v2 edit\n';
    const v2 = atomicWriteFile(paths.modelsYaml, v2Text, { expectedEtag: v1.etag });
    const sha2 = snapshotter.commitSnapshot({
      domain: 'models',
      actor: 'admin_ui',
      etag: v2.etag,
    });
    expect(sha2).not.toBe(sha1);

    const history = snapshotter.getHistory(5);
    expect(history.length).toBeGreaterThanOrEqual(2);

    // Rollback to sha1
    const rolled = snapshotter.rollbackFile({
      commitSha: sha1,
      repoRelPath: 'models.yaml',
      targetFilePath: paths.modelsYaml,
      domain: 'models',
      validate: (text) => {
        if (!text.includes('budget')) throw new Error('invalid');
      },
    });
    expect(rolled.content).toBe(v1.content);
    expect(fs.readFileSync(paths.modelsYaml, 'utf8')).toBe(v1.content);

    // Plaintext secret precheck must block commit
    expect(() =>
      snapshotter.assertNoPlaintextSecrets('api_key: sk-proj-abcdefghijklmnopqrstuvwxyz123456', 'models.yaml'),
    ).toThrowError(/plaintext secret/);
  });

  it('masks Keychain secrets without ever returning plaintext in metadata', () => {
    const kc = new KeychainStore(new InMemoryKeychainBackend());
    expect(kc.getMaskedMetadata('openai.api_key').configured).toBe(false);

    const meta = kc.set('openai.api_key', 'sk-proj-1234567890abcdef');
    expect(meta.configured).toBe(true);
    expect(meta.masked).toBe('sk-p****cdef');
    expect(meta.masked).not.toContain('1234567890');
    expect(meta.fingerprint_sha256_8).toHaveLength(8);
    expect(kc.getLoadedSecretValues()).toContain('sk-proj-1234567890abcdef');

    const shortMeta = kc.set('short.secret', 'short123');
    expect(shortMeta.masked).toBe('********');
  });

  it('propagates 4-tuple via AsyncLocalStorage, redacts secrets, and expires module debug TTL', async () => {
    const logPath = path.join(tmpDir, 'logs', 'hub.log');
    const logger = new HubLogger({ baseLevel: 'info', logFilePath: logPath });
    const received: StructuredLogRecord[] = [];
    logger.subscribe((rec) => received.push(rec));

    // Debug suppressed by default
    expect(logger.debug('channel-dingtalk', 'hidden debug')).toBeNull();

    // Enable timed debug (1s)
    logger.enableModuleDebug('channel-dingtalk', 1);
    expect(logger.isModuleDebugActive('channel-dingtalk')).toBe(true);

    runWithLogContext(
      {
        trace_id: 'tr_abc123',
        session_id: 'chat:main',
        run_id: 'run_01',
        module_id: 'channel-dingtalk',
      },
      () => {
        logger.debug('channel-dingtalk', 'secret sk-proj-1234567890abcdefghijklmnop leaked', {
          token: 'ghp_1234567890abcdefghijklmnopqrstuvwxyz',
        });
      },
    );

    expect(received).toHaveLength(1);
    const rec = received[0]!;
    expect(rec.trace_id).toBe('tr_abc123');
    expect(rec.session_id).toBe('chat:main');
    expect(rec.run_id).toBe('run_01');
    expect(rec.msg).not.toContain('sk-proj-1234567890');
    expect(rec.msg).toContain('[REDACTED:OPENAI_KEY:');
    expect(String(rec.data?.['token'])).toContain('[REDACTED:GITHUB_TOKEN:');

    // Wait for 1s TTL to expire
    await new Promise((r) => setTimeout(r, 1100));
    expect(logger.isModuleDebugActive('channel-dingtalk')).toBe(false);
    expect(logger.debug('channel-dingtalk', 'hidden again')).toBeNull();

    logger.close();
  });
});
