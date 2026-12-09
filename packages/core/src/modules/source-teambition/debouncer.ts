import type { SystemKvDao } from '../../db/index.js';

export interface TeambitionRawChange {
  eventId: string;
  taskId: string;
  parentTaskId?: string;
  eventType: string;
  field?: string;
  oldValue?: string;
  newValue?: string;
  commentText?: string;
  mentionsMe?: boolean;
  isP0?: boolean;
  tsMs: number;
}

export interface FoldedFieldChange {
  field: string;
  from: string | undefined;
  to: string | undefined;
}

export interface AggregatedTeambitionEvent {
  bucketKey: string;
  taskId: string;
  eventIds: string[];
  firstSeenMs: number;
  lastSeenMs: number;
  urgent: boolean;
  fieldChanges: FoldedFieldChange[];
  comments: string[];
}

interface PersistedBucket {
  bucketKey: string;
  taskId: string;
  eventIds: string[];
  firstSeenMs: number;
  lastSeenMs: number;
  flushAtMs: number;
  urgent: boolean;
  /** field -> { from, to } */
  fieldMap: Record<string, { from: string | undefined; to: string | undefined }>;
  comments: string[];
}

const KV_STORAGE_KEY = 'tb_debounce_buckets_v1';

/**
 * FR-WH-02 / FR-WH-03 Teambition 防抖聚合桶：
 * - 按 `tb:task:{taskId}`（子任务自动归并至父任务）聚合
 * - 默认 35s 滑动窗、`@我`/P0 缩窗 5s、最大 90s 强 flush
 * - 同字段 `A→B→C` 折叠为 `A→C`，`A→B→A` 自动消除，`task.remove` 直接取消桶
 * - 持久化至 SQLite `system_kv`，支持进程重启恢复未 flush 桶
 */
export class TeambitionDebouncer {
  private readonly buckets = new Map<string, PersistedBucket>();
  private readonly defaultWindowMs: number;
  private readonly urgentWindowMs: number;
  private readonly maxWaitMs: number;
  private readonly kvDao?: SystemKvDao;

  constructor(opts?: {
    kvDao?: SystemKvDao;
    defaultWindowMs?: number;
    urgentWindowMs?: number;
    maxWaitMs?: number;
  }) {
    if (opts?.kvDao) this.kvDao = opts.kvDao;
    this.defaultWindowMs = opts?.defaultWindowMs ?? 35_000;
    this.urgentWindowMs = opts?.urgentWindowMs ?? 5_000;
    this.maxWaitMs = opts?.maxWaitMs ?? 90_000;
    this.restoreFromDb();
  }

  private persistToDb(): void {
    if (!this.kvDao) return;
    this.kvDao.setJson(KV_STORAGE_KEY, Array.from(this.buckets.values()));
  }

  private restoreFromDb(): void {
    if (!this.kvDao) return;
    const list = this.kvDao.getJson<PersistedBucket[]>(KV_STORAGE_KEY);
    if (Array.isArray(list)) {
      for (const b of list) {
        this.buckets.set(b.bucketKey, b);
      }
    }
  }

  ingest(change: TeambitionRawChange): {
    bucketKey: string;
    cancelled: boolean;
    flushAtMs: number | null;
  } {
    const canonicalTaskId = change.parentTaskId || change.taskId;
    const bucketKey = `tb:task:${canonicalTaskId}`;

    if (change.eventType === 'task.remove') {
      this.buckets.delete(bucketKey);
      this.persistToDb();
      return { bucketKey, cancelled: true, flushAtMs: null };
    }

    const now = change.tsMs;
    const urgent = Boolean(change.mentionsMe || change.isP0);
    const windowMs = urgent ? this.urgentWindowMs : this.defaultWindowMs;

    let bucket = this.buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        bucketKey,
        taskId: canonicalTaskId,
        eventIds: [],
        firstSeenMs: now,
        lastSeenMs: now,
        flushAtMs: Math.min(now + windowMs, now + this.maxWaitMs),
        urgent,
        fieldMap: {},
        comments: [],
      };
      this.buckets.set(bucketKey, bucket);
    }

    bucket.eventIds.push(change.eventId);
    bucket.lastSeenMs = now;
    if (urgent) bucket.urgent = true;

    const maxDeadline = bucket.firstSeenMs + this.maxWaitMs;
    const nextFlush = Math.min(now + (bucket.urgent ? this.urgentWindowMs : this.defaultWindowMs), maxDeadline);
    bucket.flushAtMs = Math.min(maxDeadline, urgent ? Math.min(bucket.flushAtMs, nextFlush) : nextFlush);

    if (change.field) {
      const existing = bucket.fieldMap[change.field];
      if (!existing) {
        if (change.oldValue !== change.newValue) {
          bucket.fieldMap[change.field] = { from: change.oldValue, to: change.newValue };
        }
      } else {
        // Fold A->B->C into A->C; eliminate A->B->A
        if (existing.from === change.newValue) {
          delete bucket.fieldMap[change.field];
        } else {
          existing.to = change.newValue;
        }
      }
    }

    if (change.commentText && change.commentText.trim().length > 0) {
      bucket.comments.push(change.commentText.trim());
    }

    this.persistToDb();
    return { bucketKey, cancelled: false, flushAtMs: bucket.flushAtMs };
  }

  flushDue(nowMs = Date.now()): AggregatedTeambitionEvent[] {
    const ready: AggregatedTeambitionEvent[] = [];
    let mutated = false;

    for (const [key, bucket] of this.buckets.entries()) {
      if (bucket.flushAtMs <= nowMs) {
        this.buckets.delete(key);
        mutated = true;

        const fieldChanges: FoldedFieldChange[] = Object.entries(bucket.fieldMap).map(
          ([field, delta]) => ({ field, from: delta.from, to: delta.to }),
        );
        // If all field changes cancelled out (A->B->A) and no comments, skip emitting noise
        if (fieldChanges.length === 0 && bucket.comments.length === 0) {
          continue;
        }

        ready.push({
          bucketKey: bucket.bucketKey,
          taskId: bucket.taskId,
          eventIds: [...bucket.eventIds],
          firstSeenMs: bucket.firstSeenMs,
          lastSeenMs: bucket.lastSeenMs,
          urgent: bucket.urgent,
          fieldChanges,
          comments: [...bucket.comments],
        });
      }
    }

    if (mutated) {
      this.persistToDb();
    }
    return ready;
  }

  getPendingCount(): number {
    return this.buckets.size;
  }
}
