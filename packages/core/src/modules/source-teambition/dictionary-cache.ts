import type { SqliteDb } from '../../db/index.js';

export type TbDictionaryEntityType =
  | 'user'
  | 'project'
  | 'stage'
  | 'priority'
  | 'sprint'
  | 'custom_field';

export interface TbDictionaryEntry {
  entityType: TbDictionaryEntityType;
  scopeId: string;
  entityId: string;
  name: string;
  isSelf?: boolean;
  repoId?: string;
  isNegative?: boolean;
}

interface CacheRow {
  entity_type: TbDictionaryEntityType;
  scope_id: string;
  entity_id: string;
  name: string;
  meta_json: string | null;
  is_negative: number;
  expires_at_ms: number | null;
  updated_at_ms: number;
}

export type TbDictionaryFetcher = (
  entityType: TbDictionaryEntityType,
  scopeId: string,
  entityId: string,
) => Promise<{ name: string; meta?: Record<string, unknown> } | null>;

/**
 * FR-WH-03 本地只读字典缓存（tb_dictionary_cache）：
 * - 翻译 24 位 ObjectId，标示 isSelf 与绑定 projects/<repo_id>.yaml
 * - Cache Miss 走 Singleflight 防并发穿透
 * - 远端查询失败记 10min 负缓存并降级返回 `unknown(<id>)`
 */
export class TeambitionDictionaryCache {
  private readonly inflight = new Map<string, Promise<TbDictionaryEntry>>();

  constructor(
    private readonly db: SqliteDb,
    private readonly opts?: {
      selfUserIds?: string[];
      projectRepoMap?: Record<string, string>;
      negativeTtlMs?: number;
      positiveTtlMs?: number;
    },
  ) {}

  private isSelfUser(entityType: TbDictionaryEntityType, entityId: string): boolean {
    if (entityType !== 'user') return false;
    return this.opts?.selfUserIds?.includes(entityId) ?? false;
  }

  private resolveRepoId(entityType: TbDictionaryEntityType, entityId: string): string | undefined {
    if (entityType !== 'project') return undefined;
    return this.opts?.projectRepoMap?.[entityId];
  }

  upsert(entry: {
    entityType: TbDictionaryEntityType;
    scopeId?: string;
    entityId: string;
    name: string;
    meta?: Record<string, unknown>;
    isNegative?: boolean;
    ttlMs?: number;
  }): void {
    const now = Date.now();
    const scopeId = entry.scopeId ?? 'global';
    const isNeg = entry.isNegative ? 1 : 0;
    const ttl =
      entry.ttlMs ??
      (isNeg
        ? (this.opts?.negativeTtlMs ?? 10 * 60_000)
        : (this.opts?.positiveTtlMs ?? 24 * 3600_000));
    const expiresAt = now + ttl;

    this.db
      .prepare(
        `INSERT INTO tb_dictionary_cache
          (entity_type, scope_id, entity_id, name, meta_json, is_negative, expires_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(entity_type, scope_id, entity_id) DO UPDATE SET
           name = excluded.name,
           meta_json = excluded.meta_json,
           is_negative = excluded.is_negative,
           expires_at_ms = excluded.expires_at_ms,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        entry.entityType,
        scopeId,
        entry.entityId,
        entry.name,
        entry.meta ? JSON.stringify(entry.meta) : null,
        isNeg,
        expiresAt,
        now,
      );
  }

  getCached(
    entityType: TbDictionaryEntityType,
    entityId: string,
    scopeId = 'global',
    nowMs = Date.now(),
  ): TbDictionaryEntry | null {
    const row = this.db
      .prepare(
        `SELECT * FROM tb_dictionary_cache
         WHERE entity_type = ? AND scope_id = ? AND entity_id = ?`,
      )
      .get(entityType, scopeId, entityId) as CacheRow | undefined;

    if (!row) return null;
    if (row.expires_at_ms !== null && row.expires_at_ms <= nowMs) {
      return null;
    }

    const repoId = this.resolveRepoId(entityType, entityId);
    return {
      entityType: row.entity_type,
      scopeId: row.scope_id,
      entityId: row.entity_id,
      name: row.name,
      isSelf: this.isSelfUser(entityType, entityId),
      ...(repoId ? { repoId } : {}),
      isNegative: row.is_negative === 1,
    };
  }

  async resolve(
    entityType: TbDictionaryEntityType,
    entityId: string,
    fetcher?: TbDictionaryFetcher,
    scopeId = 'global',
  ): Promise<TbDictionaryEntry> {
    const cached = this.getCached(entityType, entityId, scopeId);
    if (cached) return cached;

    const sfKey = `${entityType}:${scopeId}:${entityId}`;
    const existing = this.inflight.get(sfKey);
    if (existing) return existing;

    const promise = (async (): Promise<TbDictionaryEntry> => {
      try {
        if (fetcher) {
          const fetched = await fetcher(entityType, scopeId, entityId);
          if (fetched) {
            this.upsert({
              entityType,
              scopeId,
              entityId,
              name: fetched.name,
              ...(fetched.meta ? { meta: fetched.meta } : {}),
              isNegative: false,
            });
            const repoId = this.resolveRepoId(entityType, entityId);
            return {
              entityType,
              scopeId,
              entityId,
              name: fetched.name,
              isSelf: this.isSelfUser(entityType, entityId),
              ...(repoId ? { repoId } : {}),
              isNegative: false,
            };
          }
        }
      } catch {
        // Fall through to negative cache
      }

      const fallbackName = `unknown(${entityId})`;
      this.upsert({
        entityType,
        scopeId,
        entityId,
        name: fallbackName,
        isNegative: true,
      });
      return {
        entityType,
        scopeId,
        entityId,
        name: fallbackName,
        isSelf: this.isSelfUser(entityType, entityId),
        isNegative: true,
      };
    })();

    this.inflight.set(sfKey, promise);
    try {
      return await promise;
    } finally {
      this.inflight.delete(sfKey);
    }
  }
}
