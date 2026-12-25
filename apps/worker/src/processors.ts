import { assertSafeOutboundUrl } from '@payorch/contracts';
import { getPrismaClient, type PrismaClient } from '@payorch/db';

const POLL_BACKOFF_SECONDS = [60, 180, 300, 600, 1200, 1800];
const MAX_POLL_ATTEMPTS = POLL_BACKOFF_SECONDS.length;
/**
 * Orders at real providers are checked and expired by the API (PaymentVerificationService), which can ask the provider.
 * Expiring one here without asking could throw away a payment that was made.
 */
const NOT_AT_A_REAL_PROVIDER = {
  attempts: { none: { providerCode: { notIn: ['mock', 'mock_secondary'] } } },
};
const WEBHOOK_RETRY_DELAYS_SECONDS = [30, 120, 600, 1800];

/**
 * Sweeps expired non-terminal payment orders and transitions them deterministically to EXPIRED.
 */
export async function runOrderExpirySweep(
  prisma: PrismaClient = getPrismaClient(),
): Promise<number> {
  const now = new Date();
  const candidates = await prisma.paymentOrder.findMany({
    where: {
      checkoutExpiresAt: { lt: now },
      internalStatus: { in: ['CREATED', 'CHECKOUT_READY', 'PENDING'] },
      ...NOT_AT_A_REAL_PROVIDER,
    },
    take: 100,
  });

  let expiredCount = 0;
  for (const order of candidates) {
    await prisma.$transaction(async (tx) => {
      const updated = await tx.paymentOrder.updateMany({
        where: {
          id: order.id,
          version: order.version,
          internalStatus: { in: ['CREATED', 'CHECKOUT_READY', 'PENDING'] },
        },
        data: {
          internalStatus: 'EXPIRED',
          externalTxnStatus: 'FAILED',
          nextPollAt: null,
          version: { increment: 1 },
        },
      });
      if (updated.count > 0) {
        await tx.orderStateTransition.create({
          data: {
            organizationId: order.organizationId,
            paymentOrderId: order.id,
            fromStatus: order.internalStatus,
            toStatus: 'EXPIRED',
            reason: 'Checkout session TTL elapsed (worker sweep)',
            actorType: 'WORKER',
          },
        });
        expiredCount++;
      }
    });
  }

  return expiredCount;
}

/**
 * Bounded jittered polling for unresolved active orders.
 * Never polls indefinitely: opens a PENDING_TOO_LONG reconciliation issue once max attempts are exhausted.
 */
export async function runBoundedStatusPollingSweep(
  prisma: PrismaClient = getPrismaClient(),
): Promise<{ polled: number; flaggedPendingTooLong: number }> {
  const now = new Date();
  const dueOrders = await prisma.paymentOrder.findMany({
    where: {
      internalStatus: { in: ['CHECKOUT_READY', 'PENDING'] },
      nextPollAt: { lte: now },
      checkoutExpiresAt: { gt: now },
      ...NOT_AT_A_REAL_PROVIDER,
    },
    include: {
      attempts: { orderBy: { createdAt: 'desc' }, take: 1 },
    },
    take: 50,
  });

  let polled = 0;
  let flaggedPendingTooLong = 0;

  for (const order of dueOrders) {
    const attempt = order.attempts[0];
    if (order.pollCount >= MAX_POLL_ATTEMPTS) {
      await prisma.$transaction([
        prisma.paymentOrder.update({
          where: { id: order.id },
          data: { nextPollAt: null },
        }),
        prisma.reconciliationIssue.create({
          data: {
            organizationId: order.organizationId,
            paymentOrderId: order.id,
            issueType: 'PENDING_TOO_LONG',
            category: 'PENDING_TOO_LONG',
            severity: 'MEDIUM',
            detailsJson: {
              pollCount: order.pollCount,
              note: 'Order remained pending past bounded polling budget; manual verification/reconciliation required.',
            },
          },
        }),
      ]);
      flaggedPendingTooLong++;
      continue;
    }

    const backoffSec = POLL_BACKOFF_SECONDS[order.pollCount] ?? 1800;
    const jitterMs = Math.floor(Math.random() * 15_000);
    const nextPollAt = new Date(Date.now() + backoffSec * 1000 + jitterMs);

    await prisma.$transaction([
      prisma.transactionObservation.create({
        data: {
          organizationId: order.organizationId,
          paymentOrderId: order.id,
          providerCode: attempt?.providerCode ?? 'unknown',
          observedStatus: order.internalStatus,
          observedAmount: order.amountPaise,
          observedCurrency: order.currency,
          rawMetaJson: { source: 'bounded-jittered-poll', pollAttempt: order.pollCount + 1 },
        },
      }),
      prisma.paymentOrder.update({
        where: { id: order.id },
        data: {
          lastPolledAt: now,
          pollCount: { increment: 1 },
          nextPollAt,
        },
      }),
    ]);
    polled++;
  }

  return { polled, flaggedPendingTooLong };
}

/**
 * Retries failed outbound webhook attempts that are due, enforcing SSRF checks, redirect blocking, and DLQ.
 */
export async function processDueWebhookRetries(
  prisma: PrismaClient = getPrismaClient(),
): Promise<number> {
  const now = new Date();
  const due = await prisma.webhookDeliveryAttempt.findMany({
    where: {
      status: 'FAILED',
      deadLetteredAt: null,
      nextRetryAt: { lte: now },
    },
    include: { webhookEndpoint: true },
    take: 25,
  });

  let retried = 0;
  for (const attempt of due) {
    const ep = attempt.webhookEndpoint;
    if (!ep.isActive || ep.deletedAt) {
      await prisma.webhookDeliveryAttempt.update({
        where: { id: attempt.id },
        data: { status: 'SKIPPED', nextRetryAt: null },
      });
      continue;
    }

    const allowLocal =
      ep.environment === 'SANDBOX' &&
      process.env.NODE_ENV !== 'production' &&
      process.env.ALLOW_LOCALHOST_REDIRECT_IN_SANDBOX !== 'false';
    const ssrf = await assertSafeOutboundUrl(ep.url, { allowLocalhostHttp: allowLocal });
    if (!ssrf.safe) {
      await prisma.webhookDeliveryAttempt.update({
        where: { id: attempt.id },
        data: {
          errorCategory: 'SSRF_BLOCKED',
          deadLetteredAt: now,
          nextRetryAt: null,
        },
      });
      continue;
    }

    const started = Date.now();
    const nextAttemptNum = attempt.attemptNumber + 1;
    try {
      const res = await fetch(ssrf.normalizedUrl, {
        method: 'POST',
        headers: attempt.requestHeadersJson as Record<string, string>,
        body: attempt.requestBody,
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      });
      const latencyMs = Date.now() - started;

      if (res.status >= 200 && res.status < 300) {
        await prisma.webhookDeliveryAttempt.update({
          where: { id: attempt.id },
          data: {
            status: 'DELIVERED',
            responseStatus: res.status,
            latencyMs,
            attemptNumber: nextAttemptNum,
            errorCategory: null,
            nextRetryAt: null,
          },
        });
      } else {
        const delaySec = WEBHOOK_RETRY_DELAYS_SECONDS[nextAttemptNum - 1];
        await prisma.webhookDeliveryAttempt.update({
          where: { id: attempt.id },
          data: {
            status: 'FAILED',
            responseStatus: res.status,
            latencyMs,
            attemptNumber: nextAttemptNum,
            errorCategory: res.status >= 300 && res.status < 400 ? 'REDIRECT_BLOCKED' : 'NON_2XX_RESPONSE',
            nextRetryAt: delaySec ? new Date(Date.now() + delaySec * 1000) : null,
            deadLetteredAt: delaySec ? null : now,
          },
        });
      }
    } catch {
      const delaySec = WEBHOOK_RETRY_DELAYS_SECONDS[nextAttemptNum - 1];
      await prisma.webhookDeliveryAttempt.update({
        where: { id: attempt.id },
        data: {
          status: 'FAILED',
          attemptNumber: nextAttemptNum,
          errorCategory: 'NETWORK_ERROR',
          nextRetryAt: delaySec ? new Date(Date.now() + delaySec * 1000) : null,
          deadLetteredAt: delaySec ? null : now,
        },
      });
    }
    retried++;
  }

  return retried;
}

export async function processPendingOutboxEvents(
  prisma: PrismaClient = getPrismaClient(),
): Promise<number> {
  const events = await prisma.outboxEvent.findMany({
    where: {
      status: 'PENDING',
      nextAttemptAt: { lte: new Date() },
    },
    orderBy: { createdAt: 'asc' },
    take: 50,
  });

  let processed = 0;
  for (const ev of events) {
    await prisma.outboxEvent.update({
      where: { id: ev.id },
      data: {
        status: 'PROCESSED',
        attempts: { increment: 1 },
        processedAt: new Date(),
      },
    });
    processed++;
  }

  return processed;
}

export async function recordWorkerHeartbeat(
  prisma: PrismaClient = getPrismaClient(),
): Promise<void> {
  await prisma.serviceHeartbeat.upsert({
    where: { serviceName: 'worker' },
    update: {
      status: 'HEALTHY',
      lastSeenAt: new Date(),
      metaJson: { pid: process.pid },
    },
    create: {
      serviceName: 'worker',
      status: 'HEALTHY',
      lastSeenAt: new Date(),
      metaJson: { pid: process.pid },
    },
  });
}
