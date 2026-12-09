import crypto from 'node:crypto';

export const AGENT_HUB_SIGNATURE_SUFFIX = '— 🤖 Agent Hub';

/**
 * FR-WH-03 防自伤回环双保险：
 * - 严禁直接按用户本人 ID 过滤（否则会吞掉主人在 Teambition 网页端手写的评论！）
 * - 双重精准识别：
 *   1. 写前内容哈希（TTL 120s）匹配；
 *   2. 评论尾标 `— 🤖 Agent Hub` 匹配。
 */
export class TeambitionAntiLoopGuard {
  private readonly recentWrites = new Map<string, number>();

  constructor(private readonly ttlMs = 120_000) {}

  private hashWrite(taskId: string, content: string): string {
    return crypto
      .createHash('sha256')
      .update(`${taskId}::${content.trim()}`)
      .digest('hex');
  }

  private prune(nowMs: number): void {
    for (const [key, expiresAt] of this.recentWrites.entries()) {
      if (expiresAt <= nowMs) {
        this.recentWrites.delete(key);
      }
    }
  }

  recordOutboundWrite(taskId: string, content: string, nowMs = Date.now()): void {
    this.prune(nowMs);
    this.recentWrites.set(this.hashWrite(taskId, content), nowMs + this.ttlMs);
  }

  isSelfEcho(taskId: string, content: string, nowMs = Date.now()): boolean {
    this.prune(nowMs);
    const trimmed = content.trim();
    if (trimmed.endsWith(AGENT_HUB_SIGNATURE_SUFFIX) || trimmed.includes(AGENT_HUB_SIGNATURE_SUFFIX)) {
      return true;
    }
    const key = this.hashWrite(taskId, trimmed);
    const expiresAt = this.recentWrites.get(key);
    return expiresAt !== undefined && expiresAt > nowMs;
  }
}
