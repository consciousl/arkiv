import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';

interface BucketState {
  count: number;
  resetAt: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

/**
 * 进程内滑动起始固定窗口限流（T-2.7 / §6.2 / §5.4 / FR-70）。
 * 本版单机、不引入 Redis：按 bucket + 用户/IP 维度隔离，窗口到期自动重置，
 * 定期清理过期桶避免内存增长。阈值全部来自配置，重启即生效。
 */
@Injectable()
export class RateLimitService implements OnModuleInit, OnModuleDestroy {
  private readonly buckets = new Map<string, BucketState>();
  private timer?: NodeJS.Timeout;

  onModuleInit(): void {
    this.timer = setInterval(() => this.cleanup(), 60_000);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.buckets.clear();
  }

  consume(bucket: string, identity: string, max: number, windowSeconds: number): RateLimitDecision {
    const now = Date.now();
    const key = `${bucket}:${identity}`;
    const current = this.buckets.get(key);
    if (!current || current.resetAt <= now) {
      this.buckets.set(key, { count: 1, resetAt: now + windowSeconds * 1000 });
      return { allowed: true, remaining: Math.max(0, max - 1), retryAfterSeconds: 0 };
    }
    if (current.count >= max) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((current.resetAt - now) / 1000)),
      };
    }
    current.count += 1;
    return {
      allowed: true,
      remaining: Math.max(0, max - current.count),
      retryAfterSeconds: 0,
    };
  }

  cleanup(now = Date.now()): number {
    let removed = 0;
    for (const [key, state] of this.buckets) {
      if (state.resetAt <= now) {
        this.buckets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
}
