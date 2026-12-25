import { Injectable } from '@nestjs/common';
import type { OrderInternalStatus, Prisma } from '@payorch/db';
import { mapInternalStatusToLegacyTxnStatus } from '@payorch/contracts';
import { PrismaService } from '../prisma/prisma.module';
import { sha256Hex } from '../common/crypto';

export interface VerifiedTransitionInput {
  organizationId: string;
  paymentOrderId: string;
  providerAttemptId?: string;
  targetStatus: OrderInternalStatus;
  reason: string;
  actorType: 'PROVIDER_CALLBACK' | 'STATUS_POLL' | 'SYSTEM' | 'WORKER';
  actorId?: string;
  expectedAmountPaise?: bigint;
  expectedCurrency?: string;
  expectedProviderAccountRef?: string | null;
  receivedProviderAccountRef?: string;
  verifiedUtr?: string;
  rawEvidence?: Record<string, unknown>;
}

export interface TransitionDecision {
  changed: boolean;
  fromStatus: OrderInternalStatus;
  toStatus: OrderInternalStatus;
  reconciliationCreated: boolean;
  reconciliationCategory?: string;
  outboxEventId?: string;
}

export function decideNextOrderStatus(
  current: OrderInternalStatus,
  target: OrderInternalStatus,
): {
  next: OrderInternalStatus;
  changed: boolean;
  needsReconciliation: boolean;
  reconciliationCategory?: string;
  reasonNote?: string;
} {
  if (current === target) {
    return { next: current, changed: false, needsReconciliation: false };
  }

  // Never overwrite trustworthy VERIFIED_SUCCESS
  if (current === 'VERIFIED_SUCCESS') {
    const conflict =
      target === 'VERIFIED_FAILURE' || target === 'CANCELED' || target === 'EXPIRED';
    return {
      next: 'VERIFIED_SUCCESS',
      changed: false,
      needsReconciliation: conflict,
      reconciliationCategory: conflict ? 'CONFLICTING_OR_LATE_EVENT' : undefined,
      reasonNote: conflict
        ? `Ignored conflicting ${target} after VERIFIED_SUCCESS`
        : 'Already VERIFIED_SUCCESS',
    };
  }

  // Late verified success after EXPIRED or CANCELED -> REVIEW_REQUIRED + reconciliation issue
  if (
    (current === 'EXPIRED' || current === 'CANCELED') &&
    target === 'VERIFIED_SUCCESS'
  ) {
    return {
      next: 'REVIEW_REQUIRED',
      changed: true,
      needsReconciliation: true,
      reconciliationCategory: 'LATE_SUCCESS',
      reasonNote: `Late provider VERIFIED_SUCCESS arrived after ${current}`,
    };
  }

  // Late failure/pending after terminal non-success stays terminal
  if (
    (current === 'EXPIRED' || current === 'CANCELED' || current === 'VERIFIED_FAILURE') &&
    (target === 'PENDING' || target === 'CHECKOUT_READY' || target === 'EXPIRED')
  ) {
    return {
      next: current,
      changed: false,
      needsReconciliation: false,
      reasonNote: `Ignored regression to ${target} from terminal ${current}`,
    };
  }

  // Late success after VERIFIED_FAILURE -> REVIEW_REQUIRED
  if (current === 'VERIFIED_FAILURE' && target === 'VERIFIED_SUCCESS') {
    return {
      next: 'REVIEW_REQUIRED',
      changed: true,
      needsReconciliation: true,
      reconciliationCategory: 'CONFLICTING_OR_LATE_EVENT',
      reasonNote: 'Conflicting VERIFIED_SUCCESS after VERIFIED_FAILURE',
    };
  }

  return { next: target, changed: true, needsReconciliation: false };
}

@Injectable()
export class OrderStateMachineService {
  constructor(private readonly prisma: PrismaService) {}

  async applyTransition(input: VerifiedTransitionInput): Promise<TransitionDecision> {
    return this.prisma.$transaction(async (tx) => {
      // Row-level lock for deterministic concurrent transitions
      const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "PaymentOrder"
        WHERE id = ${input.paymentOrderId} AND "organizationId" = ${input.organizationId}
        FOR UPDATE
      `;
      if (lockedRows.length === 0) {
        throw new Error('PaymentOrder not found for tenant');
      }

      const order = await tx.paymentOrder.findFirstOrThrow({
        where: { id: input.paymentOrderId, organizationId: input.organizationId },
      });

      // Strictly verify expected amount, currency, and provider account before VERIFIED_SUCCESS
      if (input.targetStatus === 'VERIFIED_SUCCESS') {
        const amountMismatch =
          input.expectedAmountPaise !== undefined &&
          input.expectedAmountPaise !== order.amountPaise;
        const currencyMismatch =
          input.expectedCurrency !== undefined &&
          input.expectedCurrency.toUpperCase() !== order.currency.toUpperCase();
        const accountMismatch =
          Boolean(input.expectedProviderAccountRef) &&
          Boolean(input.receivedProviderAccountRef) &&
          input.expectedProviderAccountRef !== input.receivedProviderAccountRef;

        if (amountMismatch || currencyMismatch || accountMismatch) {
          const category = amountMismatch
            ? 'AMOUNT_MISMATCH'
            : currencyMismatch
              ? 'CURRENCY_MISMATCH'
              : 'ACCOUNT_MISMATCH';

          await tx.reconciliationIssue.create({
            data: {
              organizationId: order.organizationId,
              paymentOrderId: order.id,
              issueType: category,
              category,
              severity: 'CRITICAL',
              detailsJson: {
                expectedAmountPaise: order.amountPaise.toString(),
                receivedAmountPaise: input.expectedAmountPaise?.toString() ?? null,
                expectedCurrency: order.currency,
                receivedCurrency: input.expectedCurrency ?? null,
                expectedProviderAccountRef: input.expectedProviderAccountRef ?? null,
                receivedProviderAccountRef: input.receivedProviderAccountRef ?? null,
              },
            },
          });

          const updated = await tx.paymentOrder.update({
            where: { id: order.id, version: order.version },
            data: {
              internalStatus: 'REVIEW_REQUIRED',
              externalTxnStatus: 'PENDING',
              version: { increment: 1 },
            },
          });

          await tx.orderStateTransition.create({
            data: {
              organizationId: order.organizationId,
              paymentOrderId: order.id,
              fromStatus: order.internalStatus,
              toStatus: updated.internalStatus,
              reason: `Verification mismatch (${category}); public status held at PENDING for reconciliation`,
              actorType: input.actorType,
              actorId: input.actorId,
            },
          });

          return {
            changed: true,
            fromStatus: order.internalStatus,
            toStatus: 'REVIEW_REQUIRED',
            reconciliationCreated: true,
            reconciliationCategory: category,
          };
        }
      }

      const decision = decideNextOrderStatus(order.internalStatus, input.targetStatus);
      const evidencePayload = input.rawEvidence ?? {};
      const evidenceHash = sha256Hex(JSON.stringify(evidencePayload));

      await tx.paymentEvent.create({
        data: {
          organizationId: order.organizationId,
          paymentOrderId: order.id,
          providerAttemptId: input.providerAttemptId ?? null,
          eventType: `TRANSITION_${input.targetStatus}`,
          source: input.actorType,
          verified: true,
          normalizedStatus: input.targetStatus,
          amountPaise: input.expectedAmountPaise ?? null,
          currency: input.expectedCurrency ?? null,
          utr: input.verifiedUtr ?? null,
          rawEvidenceHash: evidenceHash,
          payloadJson: evidencePayload as Prisma.InputJsonValue,
        },
      });

      if (decision.needsReconciliation) {
        const cat = decision.reconciliationCategory ?? 'CONFLICTING_OR_LATE_EVENT';
        await tx.reconciliationIssue.create({
          data: {
            organizationId: order.organizationId,
            paymentOrderId: order.id,
            issueType: cat,
            category: cat,
            severity: 'HIGH',
            detailsJson: {
              fromStatus: order.internalStatus,
              incomingStatus: input.targetStatus,
              note: decision.reasonNote ?? input.reason,
            },
          },
        });
      }

      if (!decision.changed) {
        return {
          changed: false,
          fromStatus: order.internalStatus,
          toStatus: decision.next,
          reconciliationCreated: decision.needsReconciliation,
          reconciliationCategory: decision.reconciliationCategory,
        };
      }

      const nextExternal = mapInternalStatusToLegacyTxnStatus(decision.next);
      const isSuccess = decision.next === 'VERIFIED_SUCCESS';

      await tx.paymentOrder.update({
        where: { id: order.id, version: order.version },
        data: {
          internalStatus: decision.next,
          externalTxnStatus: nextExternal,
          verifiedUtr: isSuccess ? (input.verifiedUtr ?? order.verifiedUtr) : order.verifiedUtr,
          verifiedAt: isSuccess ? new Date() : order.verifiedAt,
          nextPollAt:
            decision.next === 'VERIFIED_SUCCESS' ||
            decision.next === 'VERIFIED_FAILURE' ||
            decision.next === 'EXPIRED' ||
            decision.next === 'CANCELED'
              ? null
              : order.nextPollAt,
          version: { increment: 1 },
        },
      });

      await tx.orderStateTransition.create({
        data: {
          organizationId: order.organizationId,
          paymentOrderId: order.id,
          fromStatus: order.internalStatus,
          toStatus: decision.next,
          reason: decision.reasonNote ?? input.reason,
          actorType: input.actorType,
          actorId: input.actorId,
        },
      });

      let outboxEventId: string | undefined;
      if (decision.next === 'VERIFIED_SUCCESS' || decision.next === 'VERIFIED_FAILURE') {
        const outbox = await tx.outboxEvent.create({
          data: {
            organizationId: order.organizationId,
            aggregateType: 'PaymentOrder',
            aggregateId: order.id,
            eventType: 'MERCHANT_WEBHOOK_DISPATCH',
            payloadJson: {
              paymentOrderId: order.id,
              merchantOrderId: order.merchantOrderId,
              internalStatus: decision.next,
              externalTxnStatus: nextExternal,
            },
          },
        });
        outboxEventId = outbox.id;
      }

      return {
        changed: true,
        fromStatus: order.internalStatus,
        toStatus: decision.next,
        reconciliationCreated: decision.needsReconciliation,
        reconciliationCategory: decision.reconciliationCategory,
        outboxEventId,
      };
    });
  }
}
