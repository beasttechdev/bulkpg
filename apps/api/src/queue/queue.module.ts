import { Global, Injectable, Module, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { loadAndValidateEnv } from '../config/env';

export interface EnqueuedJob {
  queueName: string;
  jobName: string;
  data: Record<string, unknown>;
  enqueuedAt: string;
}

@Injectable()
export class QueueService implements OnModuleDestroy {
  private readonly env = loadAndValidateEnv();
  private redis: IORedis | null = null;
  private readonly queues = new Map<string, Queue>();
  public readonly memoryJobs: EnqueuedJob[] = [];

  private getQueue(name: string): Queue | null {
    if (this.env.QUEUE_DRIVER === 'memory' || !this.env.REDIS_URL) {
      return null;
    }
    if (!this.redis) {
      this.redis = new IORedis(this.env.REDIS_URL, { maxRetriesPerRequest: null });
    }
    let queue = this.queues.get(name);
    if (!queue) {
      queue = new Queue(name, { connection: this.redis });
      this.queues.set(name, queue);
    }
    return queue;
  }

  async enqueue(
    queueName: 'webhook-dispatch' | 'order-status-verify' | 'order-expiry',
    jobName: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    const queue = this.getQueue(queueName);
    if (!queue) {
      this.memoryJobs.push({
        queueName,
        jobName,
        data,
        enqueuedAt: new Date().toISOString(),
      });
      return;
    }
    await queue.add(jobName, data, {
      removeOnComplete: 500,
      removeOnFail: 1000,
    });
  }

  async isHealthy(): Promise<{ healthy: boolean; driver: string }> {
    if (this.env.QUEUE_DRIVER === 'memory' || !this.env.REDIS_URL) {
      return { healthy: true, driver: 'memory' };
    }
    try {
      if (!this.redis) {
        this.redis = new IORedis(this.env.REDIS_URL, { maxRetriesPerRequest: null });
      }
      const pong = await this.redis.ping();
      return { healthy: pong === 'PONG', driver: 'redis' };
    } catch {
      return { healthy: false, driver: 'redis' };
    }
  }

  async onModuleDestroy(): Promise<void> {
    for (const q of this.queues.values()) {
      await q.close();
    }
    if (this.redis) {
      await this.redis.quit();
    }
  }
}

@Global()
@Module({
  providers: [QueueService],
  exports: [QueueService],
})
export class QueueModule {}
