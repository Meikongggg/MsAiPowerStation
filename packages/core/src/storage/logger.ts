import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { LogContextTuple } from '@powerstation/shared';

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
};

export interface StructuredLogRecord {
  tsMs: number;
  level: LogLevel;
  trace_id: string;
  session_id?: string;
  run_id?: string;
  module_id: string;
  short_id?: string;
  msg: string;
  data?: Record<string, unknown>;
}

export type RedactStringFn = (input: string) => string;
export type LogStreamListener = (record: StructuredLogRecord) => void;

const DEFAULT_SECRET_PATTERNS: Array<{ id: string; regex: RegExp }> = [
  { id: 'OPENAI_KEY', regex: /sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g },
  { id: 'ANTHROPIC_KEY', regex: /sk-ant-[A-Za-z0-9_-]{20,}/g },
  { id: 'GEMINI_KEY', regex: /AIza[0-9A-Za-z_-]{35}/g },
  { id: 'GITHUB_TOKEN', regex: /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}/g },
  { id: 'AWS_KEY', regex: /(?:AKIA|ASIA)[0-9A-Z]{16}/g },
  { id: 'BEARER_TOKEN', regex: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi },
];

export function defaultRedactString(input: string): string {
  let out = input;
  for (const { id, regex } of DEFAULT_SECRET_PATTERNS) {
    out = out.replace(regex, (match) => {
      const hash8 = crypto.createHash('sha256').update(match).digest('hex').slice(0, 8);
      return `[REDACTED:${id}:${hash8}]`;
    });
  }
  return out;
}

export function redactUnknown(value: unknown, redactStr: RedactStringFn): unknown {
  if (typeof value === 'string') return redactStr(value);
  if (Array.isArray(value)) return value.map((item) => redactUnknown(item, redactStr));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactUnknown(v, redactStr);
    }
    return out;
  }
  return value;
}

const logContextStorage = new AsyncLocalStorage<LogContextTuple>();

export function runWithLogContext<T>(ctx: LogContextTuple, fn: () => T): T {
  return logContextStorage.run(ctx, fn);
}

export function getLogContext(): LogContextTuple | undefined {
  return logContextStorage.getStore();
}

export interface ModuleDebugEntry {
  moduleId: string;
  expiresAtMs: number;
}

/**
 * ARCH-LOG-01 / FR-OBS-01 结构化脱敏日志底座：
 * - AsyncLocalStorage 四元组透传（trace_id / session_id / run_id / module_id）
 * - 落盘前与 Live Tail 推送前强制前置脱敏（支持接入完整 SecretRedactor）
 * - 支持模块级限时 Debug（默认 15 分钟，上限 60 分钟，到期自动还原 info）
 */
export class HubLogger {
  private baseLevel: LogLevel;
  private readonly logFilePath: string | null;
  private redactStr: RedactStringFn;
  private readonly moduleDebugTimers = new Map<string, { timer: NodeJS.Timeout; expiresAtMs: number }>();
  private readonly listeners = new Set<LogStreamListener>();

  constructor(options: {
    baseLevel?: LogLevel;
    logFilePath?: string | null;
    redactStr?: RedactStringFn;
  } = {}) {
    this.baseLevel = options.baseLevel ?? 'info';
    this.logFilePath = options.logFilePath ?? null;
    this.redactStr = options.redactStr ?? defaultRedactString;
    if (this.logFilePath) {
      fs.mkdirSync(path.dirname(this.logFilePath), { recursive: true, mode: 0o700 });
    }
  }

  setRedactor(fn: RedactStringFn): void {
    this.redactStr = fn;
  }

  setBaseLevel(level: LogLevel): void {
    this.baseLevel = level;
  }

  /** 开启指定模块限时 Debug（默认 900s = 15min，硬上限 3600s = 60min） */
  enableModuleDebug(moduleId: string, ttlSec = 900): ModuleDebugEntry {
    const clampedSec = Math.max(1, Math.min(ttlSec, 3600));
    const existing = this.moduleDebugTimers.get(moduleId);
    if (existing) clearTimeout(existing.timer);

    const expiresAtMs = Date.now() + clampedSec * 1000;
    const timer = setTimeout(() => {
      this.moduleDebugTimers.delete(moduleId);
    }, clampedSec * 1000);
    timer.unref?.();

    this.moduleDebugTimers.set(moduleId, { timer, expiresAtMs });
    return { moduleId, expiresAtMs };
  }

  disableModuleDebug(moduleId: string): void {
    const existing = this.moduleDebugTimers.get(moduleId);
    if (existing) {
      clearTimeout(existing.timer);
      this.moduleDebugTimers.delete(moduleId);
    }
  }

  isModuleDebugActive(moduleId: string): boolean {
    const entry = this.moduleDebugTimers.get(moduleId);
    if (!entry) return false;
    if (Date.now() >= entry.expiresAtMs) {
      clearTimeout(entry.timer);
      this.moduleDebugTimers.delete(moduleId);
      return false;
    }
    return true;
  }

  getActiveModuleDebugs(): ModuleDebugEntry[] {
    const list: ModuleDebugEntry[] = [];
    for (const [moduleId, entry] of this.moduleDebugTimers.entries()) {
      if (Date.now() < entry.expiresAtMs) {
        list.push({ moduleId, expiresAtMs: entry.expiresAtMs });
      }
    }
    return list;
  }

  subscribe(listener: LogStreamListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  log(level: LogLevel, moduleId: string, msg: string, data?: Record<string, unknown>): StructuredLogRecord | null {
    const effectiveMinWeight = this.isModuleDebugActive(moduleId)
      ? Math.min(LEVEL_WEIGHT[this.baseLevel], LEVEL_WEIGHT.debug)
      : LEVEL_WEIGHT[this.baseLevel];

    if (LEVEL_WEIGHT[level] < effectiveMinWeight) {
      return null;
    }

    const als = getLogContext();
    const record: StructuredLogRecord = {
      tsMs: Date.now(),
      level,
      trace_id: als?.trace_id ?? 'tr_system',
      module_id: moduleId || als?.module_id || 'kernel',
      msg: this.redactStr(msg),
    };
    if (als?.session_id !== undefined) record.session_id = als.session_id;
    if (als?.run_id !== undefined) record.run_id = als.run_id;
    if (als?.short_id !== undefined) record.short_id = als.short_id;
    if (data !== undefined) {
      record.data = redactUnknown(data, this.redactStr) as Record<string, unknown>;
    }

    if (this.logFilePath) {
      fs.appendFileSync(this.logFilePath, JSON.stringify(record) + '\n', {
        encoding: 'utf8',
        mode: 0o600,
      });
    }

    for (const listener of this.listeners) {
      try {
        listener(record);
      } catch {
        // isolate subscriber error
      }
    }

    return record;
  }

  debug(moduleId: string, msg: string, data?: Record<string, unknown>): StructuredLogRecord | null {
    return this.log('debug', moduleId, msg, data);
  }

  info(moduleId: string, msg: string, data?: Record<string, unknown>): StructuredLogRecord | null {
    return this.log('info', moduleId, msg, data);
  }

  warn(moduleId: string, msg: string, data?: Record<string, unknown>): StructuredLogRecord | null {
    return this.log('warn', moduleId, msg, data);
  }

  error(moduleId: string, msg: string, data?: Record<string, unknown>): StructuredLogRecord | null {
    return this.log('error', moduleId, msg, data);
  }

  close(): void {
    for (const entry of this.moduleDebugTimers.values()) {
      clearTimeout(entry.timer);
    }
    this.moduleDebugTimers.clear();
  }
}
