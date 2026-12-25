import { Worker } from 'bullmq';
import IORedis from 'ioredis';
import { getPrismaClient } from '@payorch/db';
import {
  processDueWebhookRetries,
  processPendingOutboxEvents,
  recordWorkerHeartbeat,
  runBoundedStatusPollingSweep,
  runOrderExpirySweep,
} from './processors';

async function bootstrap(): Promise<void> {
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) {
    throw new Error('REDIS_URL is required to start @payorch/worker');
  }

  const prisma = getPrismaClient();
  const connection = new IORedis(redisUrl, { maxRetriesPerRequest: null });

  const webhookWorker = new Worker(
    'webhook-dispatch',
    async (job) => {
      console.log(
        `[worker] webhook-dispatch job=${job.id} order=${String(job.data?.paymentOrderId ?? '')}`,
      );
      await processDueWebhookRetries(prisma);
    },
    { connection, concurrency: 5 },
  );

  const statusWorker = new Worker(
    'order-status-verify',
    async (job) => {
      const orderId = String(job.data?.paymentOrderId ?? '');
      if (!orderId) return;
      const order = await prisma.paymentOrder.findUnique({
        where: { id: orderId },
        include: { attempts: { orderBy: { createdAt: 'desc' }, take: 1 } },
      });
      const providerCode = order?.attempts[0]?.providerCode;
      // Real providers are asked by the API itself
      if (!order || (providerCode !== 'mock' && providerCode !== 'mock_secondary')) return;
      await prisma.transactionObservation.create({
        data: {
          organizationId: order.organizationId,
          paymentOrderId: order.id,
          providerCode,
          observedStatus: order.internalStatus,
          observedAmount: order.amountPaise,
          observedCurrency: order.currency,
          rawMetaJson: { source: 'worker-status-poll' },
        },
      });
    },
    { connection, concurrency: 5 },
  );

  const pollInterval = setInterval(async () => {
    try {
      await recordWorkerHeartbeat(prisma);
      await processPendingOutboxEvents(prisma);
      await runOrderExpirySweep(prisma);
      await runBoundedStatusPollingSweep(prisma);
      await processDueWebhookRetries(prisma);
    } catch (err) {
      console.error('[worker] periodic tick error:', err);
    }
  }, 15_000);

  await recordWorkerHeartbeat(prisma);
  console.log('[worker] PayOrch Phase 02 background worker started');

  const shutdown = async () => {
    clearInterval(pollInterval);
    await webhookWorker.close();
    await statusWorker.close();
    await connection.quit();
    await prisma.$disconnect();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

bootstrap().catch((err) => {
  console.error('[worker] fatal startup error:', err);
  process.exit(1);
});
