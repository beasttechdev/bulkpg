import { Global, Injectable, Module, OnModuleDestroy } from '@nestjs/common';
import IORedis from 'ioredis';
import { loadAndValidateEnv } from '../config/env';

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  limit: number;
  resetAtEpochSec: number;
}

@Injectable()
export class RateLimitService implements OnModuleDestroy {
  private readonly env = loadAndValidateEnv();
  private redis: IORedis | null = null;
  private readonly memoryBuckets = new Map<string, { count: number; expiresAtMs: number }>();

  private getRedis(): IORedis | null {
    if (this.env.QUEUE_DRIVER === 'memory' || !this.env.REDIS_URL) {
      return null;
    }
    if (!this.redis) {
      this.redis = new IORedis(this.env.REDIS_URL, { maxRetriesPerRequest: 2 });
    }
    return this.redis;
  }

  async consume(
    key: string,
    limitPerWindow: number,
    windowSeconds = 60,
  ): Promise<RateLimitResult> {
    const safeLimit = Math.max(1, limitPerWindow);
    const nowMs = Date.now();
    const bucket = Math.floor(nowMs / (windowSeconds * 1000));
    const bucketKey = `rl:${key}:${bucket}`;
    const resetAtEpochSec = (bucket + 1) * windowSeconds;

    const redis = this.getRedis();
    if (redis) {
      try {
        const count = await redis.incr(bucketKey);
        if (count === 1) {
          await redis.expire(bucketKey, windowSeconds + 5);
        }
        return {
          allowed: count <= safeLimit,
          remaining: Math.max(0, safeLimit - count),
          limit: safeLimit,
          resetAtEpochSec,
        };
      } catch {
        // Fall through to bounded in-memory limiter if Redis transient error occurs
      }
    }

    const existing = this.memoryBuckets.get(bucketKey);
    const nextCount = existing && existing.expiresAtMs > nowMs ? existing.count + 1 : 1;
    this.memoryBuckets.set(bucketKey, {
      count: nextCount,
      expiresAtMs: resetAtEpochSec * 1000,
    });

    // Periodic lazy prune to keep memory bounded
    if (this.memoryBuckets.size > 5000) {
      for (const [k, v] of this.memoryBuckets.entries()) {
        if (v.expiresAtMs <= nowMs) this.memoryBuckets.delete(k);
      }
    }

    return {
      allowed: nextCount <= safeLimit,
      remaining: Math.max(0, safeLimit - nextCount),
      limit: safeLimit,
      resetAtEpochSec,
    };
  }

  async onModuleDestroy(): Promise<void> {
    if (this.redis) {
      await this.redis.quit();
    }
  }
}

@Global()
@Module({
  providers: [RateLimitService],
  exports: [RateLimitService],
})
export class RateLimitModule {}
