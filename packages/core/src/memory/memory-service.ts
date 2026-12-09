import { HubError } from '@powerstation/shared';
import { z } from 'zod';
import type { SqliteDb } from '../db/index.js';

export const ALLOWED_MEMORY_SOURCES = [
  'user_preference',
  'verified_root_cause',
  'architecture_constraint',
] as const;

export const MemoryEntryInputSchema = z.object({
  scope: z.enum(['global', 'project']).default('global'),
  projectId: z.string().nullable().optional(),
  sourceType: z.enum(ALLOWED_MEMORY_SOURCES),
  category: z.enum(['lesson', 'pitfall', 'convention', 'fact', 'preference']).default('lesson'),
  title: z.string().min(1).max(200),
  content: z.string().min(1).max(8000),
  tags: z.array(z.string()).default([]),
  sourceRef: z.string().nullable().optional(),
  confidence: z.number().min(0.1).max(1.0).default(1.0),
  nowMs: z.number().int().optional(),
});
export type MemoryEntryInput = z.infer<typeof MemoryEntryInputSchema>;

export interface MemoryEntryRow {
  id: number;
  scope: 'global' | 'project';
  project_id: string | null;
  source_type: 'user_preference' | 'verified_root_cause' | 'architecture_constraint';
  category: 'lesson' | 'pitfall' | 'convention' | 'fact' | 'preference';
  title: string;
  content: string;
  tags_json: string;
  source_ref: string | null;
  confidence: number;
  decay_weight: number;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface RankedMemoryEntry extends MemoryEntryRow {
  effectiveDecayWeight: number;
  finalScore: number;
}

const DAY_MS = 24 * 3600 * 1000;

/**
 * 60 天半衰期时间衰减权重（FR-AR-05）
 */
export function computeSixtyDayDecay(
  updatedAtMs: number,
  nowMs = Date.now(),
  halfLifeDays = 60,
): number {
  const ageDays = Math.max(0, (nowMs - updatedAtMs) / DAY_MS);
  const raw = Math.pow(0.5, ageDays / halfLifeDays);
  return Math.max(0.05, Math.min(1.0, raw));
}

function sanitizeFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'*():^]/g, '').trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t}"`).join(' OR ');
}

/**
 * FR-AR-05 / DB-070 FTS5 长期记忆治理服务：
 * - 仅允许写入 user_preference / verified_root_cause / architecture_constraint 三类高价值来源
 * - 检索结合 FTS5 BM25 与 60 天半衰期衰减权重排序
 */
export class MemoryService {
  constructor(private readonly db: SqliteDb) {}

  addMemory(rawInput: unknown): MemoryEntryRow {
    const parsed = MemoryEntryInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new HubError(
        'CFG_VALIDATION_FAILED',
        `Rejected memory entry: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
        422,
      );
    }

    const input = parsed.data;
    const now = input.nowMs ?? Date.now();
    const res = this.db
      .prepare(
        `INSERT INTO memory_entries
          (scope, project_id, source_type, category, title, content, tags_json, source_ref, confidence, decay_weight, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1.0, ?, ?)`,
      )
      .run(
        input.scope,
        input.projectId ?? null,
        input.sourceType,
        input.category,
        input.title,
        input.content,
        JSON.stringify(input.tags),
        input.sourceRef ?? null,
        input.confidence,
        now,
        now,
      );

    return this.getById(Number(res.lastInsertRowid))!;
  }

  getById(id: number): MemoryEntryRow | undefined {
    return this.db
      .prepare('SELECT * FROM memory_entries WHERE id = ?')
      .get(id) as MemoryEntryRow | undefined;
  }

  deleteById(id: number): boolean {
    const res = this.db.prepare('DELETE FROM memory_entries WHERE id = ?').run(id);
    return res.changes > 0;
  }

  listAll(limit = 50, nowMs = Date.now()): RankedMemoryEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM memory_entries ORDER BY updated_at_ms DESC LIMIT ?')
      .all(limit) as MemoryEntryRow[];

    return rows.map((row) => {
      const effectiveDecayWeight = computeSixtyDayDecay(row.updated_at_ms, nowMs);
      return {
        ...row,
        effectiveDecayWeight,
        finalScore: effectiveDecayWeight * row.confidence,
      };
    });
  }

  search(
    query: string,
    opts?: { scope?: 'global' | 'project'; projectId?: string; limit?: number; nowMs?: number },
  ): RankedMemoryEntry[] {
    const nowMs = opts?.nowMs ?? Date.now();
    const limit = opts?.limit ?? 10;
    const ftsQuery = sanitizeFtsQuery(query);
    if (!ftsQuery) {
      return this.listAll(limit, nowMs);
    }

    const whereClauses: string[] = ['memory_fts MATCH ?'];
    const params: unknown[] = [ftsQuery];
    if (opts?.scope) {
      whereClauses.push('m.scope = ?');
      params.push(opts.scope);
    }
    if (opts?.projectId) {
      whereClauses.push('m.project_id = ?');
      params.push(opts.projectId);
    }
    params.push(Math.max(limit * 4, 40));

    const rows = this.db
      .prepare(
        `SELECT m.*, bm25(memory_fts) AS bm25_rank
         FROM memory_fts
         JOIN memory_entries m ON m.id = memory_fts.rowid
         WHERE ${whereClauses.join(' AND ')}
         LIMIT ?`,
      )
      .all(...params) as Array<MemoryEntryRow & { bm25_rank: number }>;

    const ranked: RankedMemoryEntry[] = rows.map((row) => {
      const effectiveDecayWeight = computeSixtyDayDecay(row.updated_at_ms, nowMs);
      // SQLite bm25() returns negative values (closer to -inf is more relevant); convert to positive relevance
      const bm25Relevance = 1 / (1 + Math.max(0, 1 + row.bm25_rank));
      const finalScore = bm25Relevance * effectiveDecayWeight * row.confidence;
      const { bm25_rank: _ignored, ...baseRow } = row;
      return {
        ...baseRow,
        effectiveDecayWeight,
        finalScore,
      };
    });

    // Fallback substring search for CJK queries (SQLite unicode61 does not segment continuous CJK)
    if (ranked.length === 0 && query.trim().length > 0) {
      const likePattern = `%${query.trim()}%`;
      const fbWhere: string[] = ['(title LIKE ? OR content LIKE ? OR tags_json LIKE ?)'];
      const fbParams: unknown[] = [likePattern, likePattern, likePattern];
      if (opts?.scope) {
        fbWhere.push('scope = ?');
        fbParams.push(opts.scope);
      }
      if (opts?.projectId) {
        fbWhere.push('project_id = ?');
        fbParams.push(opts.projectId);
      }
      fbParams.push(limit);

      const fallbackRows = this.db
        .prepare(`SELECT * FROM memory_entries WHERE ${fbWhere.join(' AND ')} ORDER BY updated_at_ms DESC LIMIT ?`)
        .all(...fbParams) as MemoryEntryRow[];

      for (const row of fallbackRows) {
        const effectiveDecayWeight = computeSixtyDayDecay(row.updated_at_ms, nowMs);
        ranked.push({
          ...row,
          effectiveDecayWeight,
          finalScore: 0.5 * effectiveDecayWeight * row.confidence,
        });
      }
    }

    ranked.sort((a, b) => b.finalScore - a.finalScore);
    return ranked.slice(0, limit);
  }
}
