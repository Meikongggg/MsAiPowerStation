import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { HubError } from '@powerstation/shared';

export const KEYCHAIN_SERVICE = 'com.agent-hub.secrets';

export interface MaskedSecretMetadata {
  account: string;
  configured: boolean;
  masked: string | null;
  fingerprint_sha256_8: string | null;
  updated_at_ms: number | null;
}

export interface KeychainBackend {
  get(service: string, account: string): string | undefined;
  set(service: string, account: string, secret: string): void;
  delete(service: string, account: string): boolean;
}

/** 默认 macOS Login Keychain 后端（/usr/bin/security） */
export class MacOsKeychainBackend implements KeychainBackend {
  get(service: string, account: string): string | undefined {
    try {
      const value = execFileSync(
        '/usr/bin/security',
        ['find-generic-password', '-s', service, '-a', account, '-w'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim();
      return value.length > 0 ? value : undefined;
    } catch {
      return undefined;
    }
  }

  set(service: string, account: string, secret: string): void {
    try {
      execFileSync(
        '/usr/bin/security',
        ['add-generic-password', '-U', '-s', service, '-a', account, '-w', secret],
        { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] },
      );
    } catch (err) {
      throw new HubError(
        'CFG_KEYCHAIN_UNAVAILABLE',
        `Failed to write Keychain account "${account}": ${err instanceof Error ? err.message : String(err)}`,
        500,
      );
    }
  }

  delete(service: string, account: string): boolean {
    try {
      execFileSync(
        '/usr/bin/security',
        ['delete-generic-password', '-s', service, '-a', account],
        { encoding: 'utf8', stdio: ['ignore', 'ignore', 'ignore'] },
      );
      return true;
    } catch {
      return false;
    }
  }
}

/** 内存 Mock 后端（供单测与离线沙箱测试） */
export class InMemoryKeychainBackend implements KeychainBackend {
  private readonly store = new Map<string, string>();

  get(service: string, account: string): string | undefined {
    return this.store.get(`${service}::${account}`);
  }

  set(service: string, account: string, secret: string): void {
    this.store.set(`${service}::${account}`, secret);
  }

  delete(service: string, account: string): boolean {
    return this.store.delete(`${service}::${account}`);
  }
}

export function maskSecretValue(secret: string): string {
  if (secret.length < 12) return '********';
  const prefix = secret.slice(0, 4);
  const suffix = secret.slice(-4);
  return `${prefix}****${suffix}`;
}

/**
 * FS-KC-001/002 macOS Keychain 封装：
 * - 单一 Service `com.agent-hub.secrets`
 * - 零明文回显（getMaskedMetadata 仅返回掩码与 sha256 前 8 位指纹）
 * - 支持向 SecretRedactor 广播已加载凭据明文以建立内存反向指纹库
 */
export class KeychainStore {
  private readonly service: string;
  private readonly backend: KeychainBackend;
  private readonly cache = new Map<string, { value: string; updatedAtMs: number }>();
  private readonly listeners = new Set<() => void>();

  constructor(backend: KeychainBackend = new MacOsKeychainBackend(), service = KEYCHAIN_SERVICE) {
    this.backend = backend;
    this.service = service;
  }

  get(account: string): string | undefined {
    const cached = this.cache.get(account);
    if (cached) return cached.value;
    const val = this.backend.get(this.service, account);
    if (val !== undefined) {
      this.cache.set(account, { value: val, updatedAtMs: Date.now() });
      this.notifyListeners();
    }
    return val;
  }

  set(account: string, secret: string): MaskedSecretMetadata {
    if (!secret.trim()) {
      throw new HubError('CFG_VALIDATION_FAILED', `Secret value for "${account}" cannot be empty.`, 400);
    }
    this.backend.set(this.service, account, secret);
    const now = Date.now();
    this.cache.set(account, { value: secret, updatedAtMs: now });
    this.notifyListeners();
    return this.getMaskedMetadata(account);
  }

  delete(account: string): boolean {
    const deleted = this.backend.delete(this.service, account);
    this.cache.delete(account);
    this.notifyListeners();
    return deleted;
  }

  getMaskedMetadata(account: string): MaskedSecretMetadata {
    const value = this.get(account);
    if (value === undefined) {
      return {
        account,
        configured: false,
        masked: null,
        fingerprint_sha256_8: null,
        updated_at_ms: null,
      };
    }
    const fp = crypto.createHash('sha256').update(value).digest('hex').slice(0, 8);
    const updatedAtMs = this.cache.get(account)?.updatedAtMs ?? null;
    return {
      account,
      configured: true,
      masked: maskSecretValue(value),
      fingerprint_sha256_8: fp,
      updated_at_ms: updatedAtMs,
    };
  }

  listMaskedMetadata(accounts: readonly string[]): MaskedSecretMetadata[] {
    return accounts.map((acc) => this.getMaskedMetadata(acc));
  }

  /** 仅提供给 SecretRedactor 建立内存反向指纹库，严禁输出到日志或 API */
  getLoadedSecretValues(): string[] {
    const values: string[] = [];
    for (const entry of this.cache.values()) {
      if (entry.value.length >= 8) {
        values.push(entry.value);
      }
    }
    return values;
  }

  onUpdate(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyListeners(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // isolate listener error
      }
    }
  }
}
