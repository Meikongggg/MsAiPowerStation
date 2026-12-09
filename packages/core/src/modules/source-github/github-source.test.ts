import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { EdgeWebhookEnvelope } from '@powerstation/shared';
import { SourceGitHubModule } from './index.js';

describe('T3.5 source-github EventSourceAdapter', () => {
  it('verifies X-Hub-Signature-256, drops bot comments, and normalizes PR events', async () => {
    const secret = 'gh-webhook-secret';
    const mod = new SourceGitHubModule({ webhookSecret: secret });

    const prBody = JSON.stringify({
      action: 'opened',
      repository: { full_name: 'acme/core' },
      sender: { login: 'alice', type: 'User' },
      pull_request: {
        number: 108,
        title: 'Add OAuth PKCE support',
        body: 'Implements PKCE flow',
        html_url: 'https://github.com/acme/core/pull/108',
      },
    });
    const validSig = `sha256=${crypto.createHmac('sha256', secret).update(prBody, 'utf8').digest('hex')}`;

    const env: EdgeWebhookEnvelope = {
      envelopeId: 'gh-1',
      source: 'github',
      receivedAtMs: Date.now(),
      headers: {
        'x-github-event': 'pull_request',
        'x-hub-signature-256': validSig,
      },
      rawBody: prBody,
      pathTokenVerified: true,
    };

    expect(await mod.verifySignature(env)).toBe(true);
    expect(
      await mod.verifySignature({
        ...env,
        headers: { ...env.headers, 'x-hub-signature-256': 'sha256=0000' },
      }),
    ).toBe(false);

    const enriched = await mod.prefilterAndEnrich(env);
    expect(enriched.drop).toBe(false);
    expect(enriched.enrichedPayload?.entityType).toBe('pr');
    expect(enriched.enrichedPayload?.entityNumber).toBe(108);
    expect(enriched.enrichedPayload?.repoFullName).toBe('acme/core');

    // Bot comment must be dropped
    const botEnv: EdgeWebhookEnvelope = {
      envelopeId: 'gh-2',
      source: 'github',
      receivedAtMs: Date.now(),
      headers: { 'x-github-event': 'issue_comment' },
      rawBody: JSON.stringify({
        action: 'created',
        sender: { login: 'dependabot[bot]', type: 'Bot' },
        comment: { body: 'Bump lodash' },
      }),
      pathTokenVerified: true,
    };
    const botRes = await mod.prefilterAndEnrich(botEnv);
    expect(botRes.drop).toBe(true);
    expect(botRes.dropReason).toContain('GITHUB_BOT_COMMENT');
  });
});
