import crypto from 'node:crypto';
import {
  type EdgeWebhookEnvelope,
  type EventSourceAdapter,
  type ModuleRuntimeStatus,
  type PowerModule,
  type PowerModuleManifest,
} from '@powerstation/shared';
import type { KernelContext } from '../../kernel/power-kernel.js';

export const SOURCE_GITHUB_MANIFEST: PowerModuleManifest = {
  id: 'source-github',
  name: 'GitHub Webhook Source',
  version: '0.1.0',
  kind: 'event_source',
  dependencies: [],
  reloadMode: 'hot_swap',
  uiMeta: [
    {
      path: 'github.webhook_secret',
      label: 'GitHub Webhook Secret',
      description: '用于验证 X-Hub-Signature-256 签名（存储于 macOS Keychain）',
      widget: 'secret-keychain',
      keychainAccount: 'github.webhook_secret',
      group: 'github',
      order: 10,
      reloadMode: 'hot_swap',
      monotonicTighten: 'none',
    },
  ],
};

const IGNORED_GITHUB_EVENTS = new Set(['ping', 'star', 'watch', 'fork']);

export interface GitHubEnrichedPayload {
  githubEvent: string;
  action: string;
  repoFullName: string;
  entityType: 'pr' | 'issue' | 'ci' | 'other';
  entityNumber?: number;
  title: string;
  body: string;
  url?: string;
  actorLogin: string;
  actorIsBot: boolean;
}

function verifyGitHubSignature(rawBody: string, headerSig: string | undefined, secret: string): boolean {
  if (!headerSig || !secret) return false;
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`;
  const a = Buffer.from(headerSig.trim(), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * FR-WH-02 / MOD-003 GitHub 标准 EventSourceAdapter：
 * - 校验 X-Hub-Signature-256
 * - 过滤 ping/star/机器人评论噪音
 * - 归一化 PR / Issue / CheckRun 关键字段
 */
export class SourceGitHubModule implements PowerModule<KernelContext>, EventSourceAdapter {
  public readonly manifest = SOURCE_GITHUB_MANIFEST;
  public readonly sourceId = 'github';

  private ctx: KernelContext | null = null;
  private readonly overrideSecret?: string;

  constructor(opts?: { webhookSecret?: string }) {
    if (opts?.webhookSecret) this.overrideSecret = opts.webhookSecret;
  }

  async init(ctx: KernelContext): Promise<void> {
    this.ctx = ctx;
  }

  async start(): Promise<void> {
    this.ctx?.registry.registerEventSource(this);
  }

  async stop(_reason: string): Promise<void> {
    this.ctx?.registry.unregisterEventSource(this.sourceId);
  }

  async healthCheck(): Promise<ModuleRuntimeStatus> {
    return {
      moduleId: this.manifest.id,
      enabled: true,
      lifecycleState: 'RUNNING',
      health: 'HEALTHY',
      summary: 'GitHub X-Hub-Signature-256 & PR/Issue/CI normalizer ready',
      lastCheckedAtMs: Date.now(),
    };
  }

  private getSecret(): string {
    if (this.overrideSecret) return this.overrideSecret;
    return this.ctx?.keychain.get('github.webhook_secret') ?? '';
  }

  async verifySignature(envelope: EdgeWebhookEnvelope): Promise<boolean> {
    const secret = this.getSecret();
    return verifyGitHubSignature(envelope.rawBody, envelope.headers['x-hub-signature-256'], secret);
  }

  async prefilterAndEnrich(
    envelope: EdgeWebhookEnvelope,
  ): Promise<{ drop: boolean; dropReason?: string; enrichedPayload?: GitHubEnrichedPayload }> {
    const ghEvent = (envelope.headers['x-github-event'] ?? 'unknown').toLowerCase();
    if (IGNORED_GITHUB_EVENTS.has(ghEvent)) {
      return { drop: true, dropReason: `GITHUB_IGNORED_EVENT:${ghEvent}` };
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(envelope.rawBody) as Record<string, unknown>;
    } catch {
      return { drop: true, dropReason: 'GITHUB_INVALID_JSON' };
    }

    const sender = (payload['sender'] ?? {}) as Record<string, unknown>;
    const actorLogin = typeof sender['login'] === 'string' ? sender['login'] : 'unknown';
    const actorIsBot =
      sender['type'] === 'Bot' || actorLogin.toLowerCase().endsWith('[bot]');

    // Drop noisy bot comments on PRs/Issues
    if (actorIsBot && (ghEvent === 'issue_comment' || ghEvent === 'pull_request_review_comment')) {
      return { drop: true, dropReason: `GITHUB_BOT_COMMENT:${actorLogin}` };
    }

    const repo = (payload['repository'] ?? {}) as Record<string, unknown>;
    const repoFullName = typeof repo['full_name'] === 'string' ? repo['full_name'] : 'unknown/repo';
    const action = typeof payload['action'] === 'string' ? payload['action'] : ghEvent;

    const pr = payload['pull_request'] as Record<string, unknown> | undefined;
    const issue = payload['issue'] as Record<string, unknown> | undefined;
    const checkRun = payload['check_run'] as Record<string, unknown> | undefined;
    const comment = payload['comment'] as Record<string, unknown> | undefined;

    let entityType: GitHubEnrichedPayload['entityType'] = 'other';
    let entityNumber: number | undefined;
    let title = '';
    let body = '';
    let url: string | undefined;

    if (pr) {
      entityType = 'pr';
      if (typeof pr['number'] === 'number') entityNumber = pr['number'];
      title = typeof pr['title'] === 'string' ? pr['title'] : '';
      body = typeof comment?.['body'] === 'string'
        ? comment['body']
        : typeof pr['body'] === 'string'
          ? pr['body']
          : '';
      if (typeof pr['html_url'] === 'string') url = pr['html_url'];
    } else if (issue) {
      entityType = 'issue';
      if (typeof issue['number'] === 'number') entityNumber = issue['number'];
      title = typeof issue['title'] === 'string' ? issue['title'] : '';
      body = typeof comment?.['body'] === 'string'
        ? comment['body']
        : typeof issue['body'] === 'string'
          ? issue['body']
          : '';
      if (typeof issue['html_url'] === 'string') url = issue['html_url'];
    } else if (checkRun) {
      entityType = 'ci';
      title = typeof checkRun['name'] === 'string' ? checkRun['name'] : 'check_run';
      const conclusion = typeof checkRun['conclusion'] === 'string' ? checkRun['conclusion'] : '';
      body = `status=${String(checkRun['status'] ?? '')} conclusion=${conclusion}`;
      if (typeof checkRun['html_url'] === 'string') url = checkRun['html_url'];
    }

    return {
      drop: false,
      enrichedPayload: {
        githubEvent: ghEvent,
        action,
        repoFullName,
        entityType,
        ...(entityNumber !== undefined ? { entityNumber } : {}),
        title,
        body,
        ...(url ? { url } : {}),
        actorLogin,
        actorIsBot,
      },
    };
  }
}
