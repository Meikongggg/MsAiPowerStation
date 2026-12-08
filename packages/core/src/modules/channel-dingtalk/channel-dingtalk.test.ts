import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { InboundMessage } from '@powerstation/shared';
import { openHubDatabase, runMigrations, type SqliteDb } from '../../db/index.js';
import { PowerKernel } from '../../kernel/index.js';
import { initDefaultConfigs } from '../../storage/fs-ssot.js';
import { InMemoryKeychainBackend, KeychainStore } from '../../storage/keychain.js';
import { HubLogger } from '../../storage/logger.js';
import type { HubPaths } from '../../storage/paths.js';
import {
  DingTalkChannelModule,
  DingTalkSessionRouter,
  parseSlashCommand,
} from './index.js';

describe('T1.7 DingTalk ChannelAdapter integration', () => {
  let tmpDir: string;
  let paths: HubPaths;
  let db: SqliteDb;
  let logger: HubLogger;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msai-t17-'));
    paths = initDefaultConfigs(tmpDir);
    db = openHubDatabase(paths.dbPath);
    runMigrations(db);
    logger = new HubLogger({ baseLevel: 'info' });
  });

  afterEach(() => {
    logger.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses all Slash commands accurately with zero LLM cost', () => {
    expect(parseSlashCommand('/tasks')).toEqual({ command: 'tasks' });
    expect(parseSlashCommand('/cost week')).toEqual({ command: 'cost', period: 'week' });
    expect(parseSlashCommand('/model L3')).toEqual({ command: 'model', alias: 'L3' });
    expect(parseSlashCommand('/stop #2')).toEqual({ command: 'stop', target: 2 });
    expect(parseSlashCommand('/stop all')).toEqual({ command: 'stop', target: 'all' });
    expect(parseSlashCommand('/focus #4')).toEqual({ command: 'focus', shortId: 4 });
    expect(parseSlashCommand('/diag debug channel-dingtalk 10m')).toEqual({
      command: 'diag',
      debugModule: 'channel-dingtalk',
      debugTtlSec: 600,
    });
    expect(parseSlashCommand('hello world')).toBeNull();
  });

  it('enforces P1 > P2 > P3 > P4 anti-cross-talk session routing', () => {
    const kernel = new PowerKernel({
      paths,
      db,
      keychain: new KeychainStore(new InMemoryKeychainBackend()),
      logger,
    });
    const sessions = kernel.ctx.daos.sessions;
    sessions.upsertSession({
      sessionId: 'github:org/repo#42',
      shortId: 2,
      sessionKey: 'github:org/repo#42',
      scopeType: 'task',
      title: 'PR 42',
    });
    sessions.addBinding({
      sessionId: 'github:org/repo#42',
      channelId: 'dingtalk',
      spaceType: 'group',
      spaceId: 'cid_1',
      externalCardId: 'stream:run_42',
      externalMsgId: 'msg_42',
    });

    const router = new DingTalkSessionRouter(sessions);
    const baseMsg: InboundMessage = {
      channelId: 'dingtalk',
      spaceType: 'dm',
      spaceId: 'staff_1',
      externalMsgId: 'm_new',
      senderId: 'staff_1',
      text: '帮我写个正则',
      mediaTokens: [],
      receivedAtMs: Date.now(),
    };

    // P4 fallback to chat:main
    expect(router.routeInboundMessage(baseMsg)).toMatchObject({
      sessionId: 'chat:main',
      priority: 'P4_MAIN_FALLBACK',
    });

    // P3 explicit #2 prefix
    expect(router.routeInboundMessage({ ...baseMsg, text: '@#2 加个单测' })).toMatchObject({
      sessionId: 'github:org/repo#42',
      priority: 'P3_EXPLICIT_OR_FOCUS',
      cleanedText: '加个单测',
    });

    // P2 reply msgId
    expect(router.routeInboundMessage({ ...baseMsg, repliedMsgId: 'msg_42' })).toMatchObject({
      sessionId: 'github:org/repo#42',
      priority: 'P2_REPLY',
    });

    // P1 card callback beats everything
    expect(router.routeInboundMessage(baseMsg, 'stream:run_42')).toMatchObject({
      sessionId: 'github:org/repo#42',
      priority: 'P1_CARD_OR_THREAD',
    });
  });

  it('registers with PowerKernel, enforces owner_identities whitelist, and supports reloadModule', async () => {
    const kc = new KeychainStore(new InMemoryKeychainBackend());
    const kernel = new PowerKernel({ paths, db, keychain: kc, logger });

    // Configure owner_identities.dingtalk = ['owner_1']
    const { parsed, etag } = kernel.ctx.configBus.readRaw('hub');
    const hubCfg = parsed as ReturnType<typeof kernel.ctx.configBus.getHubConfig>;
    hubCfg.owner_identities.dingtalk = ['owner_1'];
    await kernel.ctx.configBus.writeRaw({
      domain: 'hub',
      content: YAML.stringify(hubCfg),
      expectedEtag: etag,
    });

    const dtMod = new DingTalkChannelModule({ disableLiveStream: true });
    kernel.registerModule(dtMod);
    await kernel.boot({ skipCrashCheck: true });

    expect(kernel.ctx.registry.getChannel('dingtalk')).toBe(dtMod);
    expect(kernel.ctx.registry.getConsoleExtension('channel-dingtalk')).toBeDefined();

    // Non-owner callback must be rejected with 403 AUTH_OWNER_MISMATCH
    await expect(
      dtMod.handleRawCardCallback({
        corpId: 'corp',
        outTrackId: 'appr:apr_1',
        userId: 'intruder_99',
        content: JSON.stringify({
          cardPrivateData: {
            params: { action: 'approve', approval_id: 'apr_1', session_id: 'chat:main', run_id: 'run_1' },
          },
        }),
        spaceType: 'IM_GROUP',
        spaceId: 'cid_1',
      }),
    ).rejects.toThrowError(/not in hub.yaml owner_identities/);

    // Owner callback passes through
    const receivedActions: string[] = [];
    dtMod.onInboundAction(async (act) => {
      receivedActions.push(act.action);
    });
    await dtMod.handleRawCardCallback({
      corpId: 'corp',
      outTrackId: 'appr:apr_1',
      userId: 'owner_1',
      content: JSON.stringify({
        cardPrivateData: {
          params: { action: 'approve', approval_id: 'apr_1', session_id: 'chat:main', run_id: 'run_1' },
        },
      }),
      spaceType: 'IM_GROUP',
      spaceId: 'cid_1',
    });
    expect(receivedActions).toEqual(['approve']);

    // Smooth single-module reload works
    await kernel.reloadModule('channel-dingtalk', 'test_reconnect');
    expect(kernel.ctx.registry.getChannel('dingtalk')).toBe(dtMod);

    await kernel.shutdown();
  });
});
