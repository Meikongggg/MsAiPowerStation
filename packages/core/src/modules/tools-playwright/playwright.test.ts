import { describe, expect, it } from 'vitest';
import { PlaywrightReadonlyGuard } from './guard.js';
import { ToolsPlaywrightModule } from './index.js';

describe('T3.9 tools-playwright optional plugin & readonly guard', () => {
  it('stays disabled by default with zero browser processes and zero registered tools', async () => {
    const mod = new ToolsPlaywrightModule();
    expect(mod.isEnabled()).toBe(false);
    expect(mod.hasLaunchedBrowser()).toBe(false);
    expect(await mod.listTools()).toEqual([]);

    const health = await mod.healthCheck();
    expect(health.enabled).toBe(false);
    expect(health.lifecycleState).toBe('STOPPED');
  });

  it('blocks SSRF targets, non-allowlisted mutating HTTP methods, enforces 15-step circuit breaker, and suspends on 401', () => {
    const guard = new PlaywrightReadonlyGuard({ maxSteps: 15, maxDurationMs: 45_000 });

    // SSRF blocked
    expect(guard.checkRequest('http://127.0.0.1:4789/api/admin/v1/secrets', 'GET').allowed).toBe(false);
    expect(guard.checkRequest('http://169.254.169.254/latest/meta-data/', 'GET').allowed).toBe(false);
    expect(guard.checkRequest('http://[::1]:4789/', 'GET').allowed).toBe(false);

    // Mutating HTTP blocked in read-only mode
    const postCheck = guard.checkRequest('https://www.teambition.com/api/tasks', 'POST');
    expect(postCheck.allowed).toBe(false);
    expect(postCheck.reason).toContain('READONLY_MUTATION_BLOCKED');

    // 401 triggers auth-expired suspend with Web Console re-auth hint
    const authCheck = guard.checkResponseStatus(401);
    expect(authCheck.allowed).toBe(false);
    expect(authCheck.authExpired).toBe(true);
    expect(authCheck.reauthHint).toContain('一键唤起本机有头 Chrome 续登');

    // Step circuit breaker trips past 15 steps
    const stepGuard = new PlaywrightReadonlyGuard({ maxSteps: 15 });
    for (let i = 0; i < 15; i += 1) {
      expect(stepGuard.checkRequest('https://www.teambition.com/task/1', 'GET').allowed).toBe(true);
    }
    const over = stepGuard.checkRequest('https://www.teambition.com/task/1', 'GET');
    expect(over.allowed).toBe(false);
    expect(over.reason).toContain('CIRCUIT_BREAKER_STEPS');
  });
});
