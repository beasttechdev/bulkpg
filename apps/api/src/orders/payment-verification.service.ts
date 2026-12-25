import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { Prisma } from '@payorch/db';
import { ProviderAdapterError } from '@payorch/contracts';
import { PrismaService } from '../prisma/prisma.module';
import { ProviderRegistry, ProvidersService } from '../providers/providers.module';
import { QueueService } from '../queue/queue.module';
import { WebhooksService } from '../webhooks/webhooks.module';
import { OrderStateMachineService, type TransitionDecision } from './order-state-machine.service';

const MINUTE = 60_000;
/** A provider's payment page can stay usable this long after the customer opened it. */
export const PROVIDER_PAGE_MS = 20 * MINUTE;
/** A payment the bank is still deciding on is followed this long before a person has to look. */
const FOLLOW_UP_MS = 72 * 60 * MINUTE;
const OPEN = ['CHECKOUT_READY', 'PENDING'] as const;

/**
 * Asks real providers about open orders, so a payment counts even when the customer closed the page and no callback
 * arrived. Runs in the API because the provider adapters and the credential vault are here. Each check is claimed in
 * the database first, so several API servers never ask about the same order at once.
 */
@Injectable()
export class PaymentVerificationService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly providers: ProvidersService,
    private readonly registry: ProviderRegistry,
    private readonly stateMachine: OrderStateMachineService,
    private readonly webhooks: WebhooksService,
    private readonly queue: QueueService,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      void this.sweep()
        .catch((err: unknown) =>
          console.error(`[payment-verification] sweep failed: ${err instanceof Error ? err.name : 'error'}`),
        )
        .finally(() => {
          this.running = false;
        });
    }, 15_000);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Providers that take real payments. The mock ones are driven by the simulator. */
  private realProviderCodes(): string[] {
    return this.registry
      .listRegisteredAdapters()
      .filter((a) => a.integrationType !== 'MOCK' && a.capabilities.supportsStatusLookup)
      .map((a) => a.code);
  }

  isReal(providerCode: string | undefined): boolean {
    return providerCode !== undefined && this.realProviderCodes().includes(providerCode);
  }

  async sweep(): Promise<number> {
    const due = await this.prisma.paymentOrder.findMany({
      where: {
        internalStatus: { in: [...OPEN] },
        nextPollAt: { lte: new Date() },
        attempts: { some: { providerCode: { in: this.realProviderCodes() } } },
      },
      select: { id: true },
      orderBy: { nextPollAt: 'asc' },
      take: 40,
    });
    let checked = 0;
    // A few at a time: one slow provider answer must not hold up every other order
    for (let i = 0; i < due.length; i += 8) {
      const done = await Promise.all(due.slice(i, i + 8).map((o) => this.verify(o.id)));
      checked += done.filter(Boolean).length;
    }
    return checked;
  }

  /** Checks one open order, at most once in ten seconds. False when there was nothing to do. Never throws. */
  async verify(paymentOrderId: string): Promise<boolean> {
    const now = Date.now();
    const order = await this.prisma.paymentOrder.findUnique({
      where: { id: paymentOrderId },
      include: {
        attempts: { orderBy: { createdAt: 'desc' }, take: 1, include: { providerConnection: true } },
      },
    });
    const attempt = order?.attempts[0];
    if (!order || !attempt || !this.isReal(attempt.providerCode)) return false;
    if (!(OPEN as readonly string[]).includes(order.internalStatus)) return false;

    const noMorePaying = order.checkoutExpiresAt.getTime() + PROVIDER_PAGE_MS;
    const givingUp = now > order.checkoutExpiresAt.getTime() + FOLLOW_UP_MS;
    const claimed = await this.prisma.paymentOrder.updateMany({
      where: {
        id: order.id,
        internalStatus: { in: [...OPEN] },
        OR: [{ lastPolledAt: null }, { lastPolledAt: { lt: new Date(now - 10_000) } }],
      },
      data: {
        lastPolledAt: new Date(now),
        pollCount: { increment: 1 },
        nextPollAt: givingUp ? null : new Date(now + (now < noMorePaying ? MINUTE : 15 * MINUTE)),
      },
    });
    if (claimed.count === 0) return false;

    try {
      const conn = attempt.providerConnection;
      const ctx = await this.providers.buildConnectionContext(conn, 'scheduled_status_check');
      const seen = await this.registry.getAdapter(attempt.providerCode).checkStatus(ctx, attempt.providerOrderRef);
      await this.prisma.transactionObservation.create({
        data: {
          organizationId: order.organizationId,
          paymentOrderId: order.id,
          providerCode: attempt.providerCode,
          observedStatus: seen.providerStatusCode,
          observedAmount: seen.amountPaise ?? null,
          observedCurrency: seen.currency ?? null,
          observedUtr: seen.utr ?? null,
          rawMetaJson: { source: 'scheduled_check' } as Prisma.InputJsonValue,
        },
      });

      // After a failed try the customer can try again on the provider's page, so a failure waits until it is closed
      const pageMayBeOpen = now < attempt.updatedAt.getTime() + PROVIDER_PAGE_MS;
      const target =
        seen.outcome === 'VERIFIED_SUCCESS'
          ? 'VERIFIED_SUCCESS'
          : seen.outcome === 'VERIFIED_FAILURE' && !pageMayBeOpen
            ? 'VERIFIED_FAILURE'
            : seen.outcome === 'EXPIRED' || (seen.noPaymentAttempt && now > noMorePaying)
              ? 'EXPIRED'
              : null;
      if (target) {
        const decision = await this.stateMachine.applyTransition({
          organizationId: order.organizationId,
          paymentOrderId: order.id,
          providerAttemptId: attempt.id,
          targetStatus: target,
          reason: target === 'EXPIRED' ? 'Not paid in time' : 'Authoritative provider status check',
          actorType: 'STATUS_POLL',
          expectedAmountPaise: seen.amountPaise,
          expectedCurrency: seen.currency,
          expectedProviderAccountRef: conn.providerAccountRef,
          receivedProviderAccountRef: seen.providerAccountRef,
          verifiedUtr: seen.utr,
          rawEvidence: seen.rawEvidence,
        });
        await this.announce(order.organizationId, order.id, decision);
        return true;
      }
    } catch (err) {
      const why = err instanceof ProviderAdapterError ? err.category : err instanceof Error ? err.name : 'error';
      console.warn(`[payment-verification] order ${order.id} not checked: ${why}`);
    }
    if (givingUp) await this.handOver(order.organizationId, order.id);
    return true;
  }

  /** Tells the merchant's own server about a final result. */
  async announce(organizationId: string, paymentOrderId: string, decision: TransitionDecision): Promise<void> {
    if (!decision.outboxEventId) return;
    await this.webhooks.dispatchWebhooksForOrder(paymentOrderId, decision.outboxEventId);
    await this.queue.enqueue('webhook-dispatch', 'dispatch-merchant-webhook', {
      organizationId,
      paymentOrderId,
      outboxEventId: decision.outboxEventId,
    });
  }

  private async handOver(organizationId: string, paymentOrderId: string): Promise<void> {
    const open = await this.prisma.reconciliationIssue.findFirst({
      where: { organizationId, paymentOrderId, category: 'PENDING_TOO_LONG' },
    });
    if (open) return;
    await this.prisma.reconciliationIssue.create({
      data: {
        organizationId,
        paymentOrderId,
        issueType: 'PENDING_TOO_LONG',
        category: 'PENDING_TOO_LONG',
        severity: 'HIGH',
        detailsJson: { note: 'The provider gave no final answer for three days. Check this payment in the provider dashboard.' },
      },
    });
  }
}
