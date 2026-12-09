import { execFile, spawn } from 'node:child_process';

export interface QuotaWindowReading {
  usedPct: number;
  remainingPct: number;
  resetAtMs: number | null;
  observedAtMs: number;
}
export interface ProviderQuotaReadings {
  fiveHour: QuotaWindowReading | null;
  weekly: QuotaWindowReading | null;
}

const empty = (): ProviderQuotaReadings => ({ fiveHour: null, weekly: null });
const validPct = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 100;
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : null;

export function parseCodexRateLimits(raw: unknown, nowMs = Date.now()): ProviderQuotaReadings {
  const result = empty();
  const root = obj(raw);
  const limits = obj(root?.rateLimits) ?? obj(root?.rate_limits);
  const byId = obj(root?.rateLimitsByLimitId);
  const codex = limits ?? obj(byId?.codex);
  if (!codex) return result;
  for (const key of ['primary', 'secondary']) {
    const window = obj(codex[key]);
    const mins = window?.windowDurationMins ?? window?.window_minutes;
    const used = window?.usedPercent ?? window?.used_percent;
    if (!validPct(used)) continue;
    const slot = mins === 300 ? 'fiveHour' : mins === 10080 ? 'weekly' : null;
    if (!slot) continue;
    const seconds = window?.resetsAt ?? window?.resets_at;
    result[slot] = { usedPct: used, remainingPct: 100 - used,
      resetAtMs: typeof seconds === 'number' && seconds > 0 ? seconds * 1000 : null, observedAtMs: nowMs };
  }
  return result;
}

export function parseAgyUsage(raw: unknown, nowMs = Date.now()): ProviderQuotaReadings {
  const result = empty();
  const root = obj(raw);
  if (root?.status !== 'SUCCESS') return result;
  const groups = obj(obj(root.command)?.data)?.groups;
  if (!Array.isArray(groups)) return result;
  const gemini = groups.map(obj).find((g) => typeof g?.name === 'string' && /gemini/i.test(g.name));
  const buckets = gemini?.buckets;
  if (!Array.isArray(buckets)) return result;
  for (const candidate of buckets) {
    const bucket = obj(candidate);
    const slot = bucket?.window === '5h' ? 'fiveHour' : bucket?.window === 'weekly' ? 'weekly' : null;
    const fraction = bucket?.remaining_fraction;
    if (!slot || typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
    const reset = typeof bucket?.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
    const remainingPct = fraction * 100;
    result[slot] = { usedPct: 100 - remainingPct, remainingPct,
      resetAtMs: Number.isFinite(reset) && reset > 0 ? reset : null, observedAtMs: nowMs };
  }
  return result;
}

export interface QuotaProbe {
  readCodex(): Promise<ProviderQuotaReadings>;
  readAgy(): Promise<ProviderQuotaReadings>;
}

/** Read-only local CLI probes. Never log or persist raw account responses. */
export class LocalQuotaProbe implements QuotaProbe {
  async readCodex(): Promise<ProviderQuotaReadings> {
    return new Promise((resolve) => {
      const child = spawn('codex', ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] });
      let done = false;
      let buffer = '';
      const finish = (value: ProviderQuotaReadings) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.kill();
        resolve(value);
      };
      const timer = setTimeout(() => finish(empty()), 8000);
      child.on('error', () => finish(empty()));
      child.on('exit', () => finish(empty()));
      child.stdout.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        if (buffer.length > 256_000) return finish(empty());
        let idx: number;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx); buffer = buffer.slice(idx + 1);
          let message: Obj | null = null;
          try { message = obj(JSON.parse(line)); } catch { /* ignore non-JSON lines */ }
          if (message?.id === 1 && message.result) {
            child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
            child.stdin.write(JSON.stringify({ id: 2, method: 'account/rateLimits/read', params: {} }) + '\n');
          } else if (message?.id === 2) finish(parseCodexRateLimits(message.result));
        }
      });
      child.stdin.write(JSON.stringify({ id: 1, method: 'initialize', params: {
        clientInfo: { name: 'ms-ai-powerstation', title: 'MsAiPowerStation', version: '0.1.0' },
      } }) + '\n');
    });
  }

  async readAgy(): Promise<ProviderQuotaReadings> {
    return new Promise((resolve) => {
      execFile('agy', ['usage', '--json'], { timeout: 8000, maxBuffer: 256_000 }, (err, stdout) => {
        if (err) return resolve(empty());
        try { resolve(parseAgyUsage(JSON.parse(stdout))); } catch { resolve(empty()); }
      });
    });
  }
}
