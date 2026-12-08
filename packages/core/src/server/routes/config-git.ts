import { Hono } from 'hono';
import { HubError } from '@powerstation/shared';
import type { PowerKernel } from '../../kernel/power-kernel.js';

const STANDARD_SECRET_ACCOUNTS = [
  'dingtalk.client_secret',
  'openai.api_key',
  'gemini.api_key',
  'github.pat',
  'github.webhook_secret',
  'teambition.app_id',
  'teambition.app_secret',
  'teambition.tenant_id',
  'teambition.operator_id',
  'cloudflare.worker_token',
  'cloudflare.relay_shared_secret',
] as const;

export function createConfigAndSecretsRoutes(deps: { kernel: PowerKernel }): {
  configApp: Hono;
  secretsApp: Hono;
} {
  const configApp = new Hono();

  configApp.get('/:domain/history', (c) => {
    const limit = Number.parseInt(c.req.query('limit') ?? '20', 10);
    const diffSha = c.req.query('diff');
    const history = deps.kernel.ctx.configBus.getHistory(Number.isFinite(limit) ? limit : 20);
    const diff = diffSha ? deps.kernel.ctx.configBus.getDiff(diffSha) : undefined;
    return c.json({
      ok: true,
      data: { history, ...(diff !== undefined ? { diff } : {}) },
      serverTimeMs: Date.now(),
    });
  });

  configApp.post('/:domain/rollback', async (c) => {
    const domain = decodeURIComponent(c.req.param('domain'));
    const body = (await c.req.json().catch(() => ({}))) as { commitSha?: string };
    if (!body.commitSha) {
      return c.json(
        {
          ok: false,
          error: { code: 'CFG_VALIDATION_FAILED', message: 'Missing commitSha', retryable: false },
          serverTimeMs: Date.now(),
        },
        400,
      );
    }

    try {
      const res = await deps.kernel.ctx.configBus.rollback(domain, body.commitSha);
      return c.json({ ok: true, data: res, etag: res.etag, serverTimeMs: Date.now() });
    } catch (err) {
      if (err instanceof HubError) {
        return c.json(
          { ok: false, error: err.toApiErrorBody(), serverTimeMs: Date.now() },
          err.httpStatus as 400 | 404 | 422 | 500,
        );
      }
      throw err;
    }
  });

  configApp.get('/:domain', (c) => {
    const domain = decodeURIComponent(c.req.param('domain'));
    try {
      const res = deps.kernel.ctx.configBus.readRaw(domain);
      return c.json({
        ok: true,
        data: { domain, content: res.content, parsed: res.parsed, filePath: res.filePath },
        etag: res.etag,
        serverTimeMs: Date.now(),
      });
    } catch (err) {
      if (err instanceof HubError) {
        return c.json(
          { ok: false, error: err.toApiErrorBody(), serverTimeMs: Date.now() },
          err.httpStatus as 400 | 404 | 422 | 500,
        );
      }
      throw err;
    }
  });

  configApp.put('/:domain', async (c) => {
    const domain = decodeURIComponent(c.req.param('domain'));
    const body = (await c.req.json().catch(() => ({}))) as { content?: string };
    if (typeof body.content !== 'string') {
      return c.json(
        {
          ok: false,
          error: { code: 'CFG_VALIDATION_FAILED', message: 'Missing string "content"', retryable: false },
          serverTimeMs: Date.now(),
        },
        400,
      );
    }

    const ifMatch = c.req.header('if-match');
    try {
      const res = await deps.kernel.ctx.configBus.writeRaw({
        domain,
        content: body.content,
        source: 'admin_ui',
        ...(ifMatch ? { expectedEtag: ifMatch } : {}),
      });
      if (domain === 'dingtalk') {
        await deps.kernel.reloadModule('channel-dingtalk', 'config_updated').catch(() => undefined);
      }
      return c.json({
        ok: true,
        data: { domain, commitSha: res.commitSha, parsed: res.parsed },
        etag: res.etag,
        serverTimeMs: Date.now(),
      });
    } catch (err) {
      if (err instanceof HubError) {
        return c.json(
          { ok: false, error: err.toApiErrorBody(), serverTimeMs: Date.now() },
          err.httpStatus as 400 | 404 | 409 | 422 | 500,
        );
      }
      throw err;
    }
  });

  // --- Keychain Secrets API (NEVER returns plaintext!) ---
  const secretsApp = new Hono();

  secretsApp.get('/', (c) => {
    const list = deps.kernel.ctx.keychain.listMaskedMetadata(STANDARD_SECRET_ACCOUNTS);
    return c.json({ ok: true, data: { secrets: list }, serverTimeMs: Date.now() });
  });

  secretsApp.put('/:account', async (c) => {
    const account = decodeURIComponent(c.req.param('account'));
    const body = (await c.req.json().catch(() => ({}))) as { value?: string };
    if (typeof body.value !== 'string' || !body.value.trim()) {
      return c.json(
        {
          ok: false,
          error: { code: 'CFG_VALIDATION_FAILED', message: 'Missing non-empty secret "value"', retryable: false },
          serverTimeMs: Date.now(),
        },
        400,
      );
    }

    const meta = deps.kernel.ctx.keychain.set(account, body.value.trim());
    if (account === 'dingtalk.client_secret') {
      await deps.kernel.reloadModule('channel-dingtalk', 'secret_updated').catch(() => undefined);
    }
    return c.json({ ok: true, data: meta, serverTimeMs: Date.now() });
  });

  secretsApp.delete('/:account', (c) => {
    const account = decodeURIComponent(c.req.param('account'));
    const deleted = deps.kernel.ctx.keychain.delete(account);
    return c.json({ ok: true, data: { account, deleted }, serverTimeMs: Date.now() });
  });

  return { configApp, secretsApp };
}
