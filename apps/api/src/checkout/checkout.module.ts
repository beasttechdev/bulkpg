import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  GoneException,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { formatIstTimestamp, formatPaiseToFixed } from '@payorch/contracts';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.module';
import { ProviderRegistry, ProvidersService } from '../providers/providers.module';
import { OrderStateMachineService } from '../orders/order-state-machine.service';
import { WebhooksService } from '../webhooks/webhooks.module';
import { QueueService } from '../queue/queue.module';
import { MockPaymentProviderAdapter, type MockScenario } from '../providers/mock.adapter';
import { generateOpaqueToken, sha256Hex } from '../common/crypto';

const mockActionSchema = z.object({
  scenario: z.enum([
    'pending',
    'success',
    'failure',
    'timeout',
    'duplicate_callback',
    'invalid_signature',
    'amount_mismatch',
    'account_mismatch',
  ]),
  utr: z.string().regex(/^[A-Za-z0-9]{6,32}$/).optional(),
});

@Injectable()
export class CheckoutService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly providers: ProvidersService,
    private readonly registry: ProviderRegistry,
    private readonly stateMachine: OrderStateMachineService,
    private readonly webhooks: WebhooksService,
    private readonly queue: QueueService,
  ) {}

  async getCheckoutSession(rawToken: string) {
    if (!rawToken || rawToken.length < 16 || rawToken.length > 128) {
      throw new NotFoundException('Checkout session not found');
    }

    const order = await this.prisma.paymentOrder.findUnique({
      where: { checkoutTokenHash: sha256Hex(rawToken) },
      include: {
        organization: { select: { brandName: true, name: true } },
        attempts: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          include: { providerConnection: { include: { providerCatalog: true } } },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('Checkout session not found');
    }

    const isExpired =
      order.checkoutExpiresAt.getTime() < Date.now() &&
      (order.internalStatus === 'CREATED' ||
        order.internalStatus === 'CHECKOUT_READY' ||
        order.internalStatus === 'PENDING');

    if (isExpired) {
      await this.stateMachine.applyTransition({
        organizationId: order.organizationId,
        paymentOrderId: order.id,
        targetStatus: 'EXPIRED',
        reason: 'Checkout token expired',
        actorType: 'SYSTEM',
      });
      throw new GoneException('This payment link has expired');
    }

    const latestAttempt = order.attempts[0];
    const isTerminal =
      order.internalStatus === 'VERIFIED_SUCCESS' ||
      order.internalStatus === 'VERIFIED_FAILURE' ||
      order.internalStatus === 'EXPIRED' ||
      order.internalStatus === 'CANCELED';

    const providerCode = latestAttempt?.providerCode ?? 'unknown';
    const isMockProvider = providerCode === 'mock' || providerCode === 'mock_secondary';

    return {
      merchantName: order.organization.brandName || order.organization.name,
      orderId: order.merchantOrderId,
      amountInr: formatPaiseToFixed(order.amountPaise),
      currency: order.currency,
      environment: order.environment,
      internalStatus: order.internalStatus,
      txnStatus: order.externalTxnStatus,
      verifiedUtr: order.internalStatus === 'VERIFIED_SUCCESS' ? order.verifiedUtr : null,
      providerCode,
      providerName:
        latestAttempt?.providerConnection.providerCatalog.displayName ?? 'Payment Provider',
      expiresAt: order.checkoutExpiresAt,
      createdAtIst: formatIstTimestamp(order.createdAt),
      isSandboxMock:
        order.environment === 'SANDBOX' &&
        isMockProvider &&
        process.env.NODE_ENV !== 'production',
      redirectUrl: isTerminal ? order.redirectUrl : null,
    };
  }

  /**
   * Sandbox-only deterministic mock action (supports both `mock` and `mock_secondary`).
   * Routes strictly through signed provider callback verification + authoritative state machine.
   */
  async triggerSandboxMockAction(rawToken: string, body: unknown) {
    if (process.env.NODE_ENV === 'production') {
      throw new ForbiddenException('Mock actions are forbidden in production');
    }

    const parsed = mockActionSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Invalid mock scenario');
    }

    const order = await this.prisma.paymentOrder.findUnique({
      where: { checkoutTokenHash: sha256Hex(rawToken) },
      include: {
        attempts: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          include: { providerConnection: true },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('Checkout session not found');
    }
    if (order.environment !== 'SANDBOX') {
      throw new ForbiddenException('Mock actions are only permitted in SANDBOX');
    }

    const attempt = order.attempts[0];
    if (!attempt || (attempt.providerCode !== 'mock' && attempt.providerCode !== 'mock_secondary')) {
      throw new ForbiddenException('Order is not associated with a sandbox mock provider');
    }

    const adapter = this.registry.getAdapter(attempt.providerCode) as MockPaymentProviderAdapter;
    const ctx = await this.providers.buildConnectionContext(
      attempt.providerConnection,
      'sandbox_mock_action',
    );
    const scenario: MockScenario = parsed.data.scenario;

    const deliverOnce = async (eventId: string, corruptSignature: boolean) => {
      const payload = {
        eventId,
        scenario,
        providerOrderRef: attempt.providerOrderRef,
        providerAccountRef: attempt.providerConnection.providerAccountRef,
        merchantOrderId: order.merchantOrderId,
        amountPaise: order.amountPaise.toString(),
        currency: order.currency,
        utr:
          scenario === 'success' ||
          scenario === 'duplicate_callback' ||
          scenario === 'amount_mismatch' ||
          scenario === 'account_mismatch'
            ? (parsed.data.utr ?? `MOCKUTR${Date.now().toString().slice(-8)}`)
            : undefined,
      };
      const rawBody = JSON.stringify(payload);
      const validSig = adapter.signMockCallback(
        ctx.credentials.callbackSigningSecret ?? '',
        rawBody,
      );
      const signature = corruptSignature ? `bad_${validSig.slice(4)}` : validSig;

      return this.processProviderCallback(
        attempt.providerCode,
        attempt.providerConnectionId,
        { 'x-mock-signature': signature },
        rawBody,
        payload,
      );
    };

    if (scenario === 'duplicate_callback') {
      const firstEventId = `mock_evt_${generateOpaqueToken(8)}`;
      const first = await deliverOnce(firstEventId, false);
      const second = await deliverOnce(firstEventId, false);
      return {
        scenario,
        first,
        second,
        session: await this.getCheckoutSession(rawToken),
      };
    }

    const result = await deliverOnce(
      `mock_evt_${generateOpaqueToken(8)}`,
      scenario === 'invalid_signature',
    );

    return {
      scenario,
      callbackResult: result,
      session: await this.getCheckoutSession(rawToken),
    };
  }

  async processProviderCallback(
    providerCode: string,
    connectionId: string,
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
    parsedBody: Record<string, unknown>,
  ) {
    // Strictly resolve connection from server-created route identifier
    const connection = await this.prisma.providerConnection.findUnique({
      where: { id: connectionId },
    });
    if (!connection || connection.providerCode !== providerCode) {
      throw new NotFoundException('Provider connection not found');
    }

    const adapter = this.registry.getAdapter(providerCode);
    const ctx = await this.providers.buildConnectionContext(connection, 'provider_callback');
    const normalized = await adapter.verifyAndNormalizeEvent(ctx, {
      headers,
      rawBody,
      parsedBody,
    });

    const payloadHash = sha256Hex(rawBody);
    const idempotencyKey = normalized.providerEventId
      ? `${providerCode}:${connectionId}:${normalized.providerEventId}`
      : `${providerCode}:${connectionId}:${payloadHash}`;

    try {
      await this.prisma.incomingEventReceipt.create({
        data: {
          providerCode,
          providerEventId: normalized.providerEventId ?? null,
          idempotencyKey,
          signatureValid: normalized.valid,
          payloadHash,
        },
      });
    } catch {
      const existingReceipt = await this.prisma.incomingEventReceipt.findUnique({
        where: { idempotencyKey },
      });
      return {
        accepted: true,
        duplicate: true,
        signatureValid: existingReceipt?.signatureValid ?? false,
      };
    }

    if (!normalized.valid) {
      return {
        accepted: false,
        signatureValid: false,
        errorCategory: normalized.errorCategory ?? 'AUTHENTICATION',
        reason: normalized.reason ?? 'Invalid provider signature',
      };
    }

    const attempt = normalized.providerOrderRef
      ? await this.prisma.providerAttempt.findUnique({
          where: {
            providerCode_providerOrderRef: {
              providerCode,
              providerOrderRef: normalized.providerOrderRef,
            },
          },
        })
      : null;

    // Strictly bind attempt to connection's organization and connectionId (blocks callback confusion!)
    if (
      !attempt ||
      attempt.organizationId !== connection.organizationId ||
      attempt.providerConnectionId !== connection.id
    ) {
      return {
        accepted: false,
        signatureValid: true,
        errorCategory: 'REJECTED',
        reason: 'Provider callback order attempt does not match connection ownership',
      };
    }

    const targetStatus =
      normalized.outcome === 'VERIFIED_SUCCESS'
        ? 'VERIFIED_SUCCESS'
        : normalized.outcome === 'VERIFIED_FAILURE'
          ? 'VERIFIED_FAILURE'
          : normalized.outcome === 'EXPIRED'
            ? 'EXPIRED'
            : 'PENDING';

    const decision = await this.stateMachine.applyTransition({
      organizationId: attempt.organizationId,
      paymentOrderId: attempt.paymentOrderId,
      providerAttemptId: attempt.id,
      targetStatus,
      reason: `Verified ${providerCode} provider event`,
      actorType: 'PROVIDER_CALLBACK',
      actorId: normalized.providerEventId,
      expectedAmountPaise: normalized.amountPaise,
      expectedCurrency: normalized.currency,
      expectedProviderAccountRef: connection.providerAccountRef,
      receivedProviderAccountRef: normalized.providerAccountRef,
      verifiedUtr: normalized.utr,
      rawEvidence: normalized.rawEvidence,
    });

    await this.prisma.incomingEventReceipt.update({
      where: { idempotencyKey },
      data: { processedAt: new Date() },
    });

    if (decision.outboxEventId) {
      await this.webhooks.dispatchWebhooksForOrder(
        attempt.paymentOrderId,
        decision.outboxEventId,
      );
      await this.queue.enqueue('webhook-dispatch', 'dispatch-merchant-webhook', {
        organizationId: attempt.organizationId,
        paymentOrderId: attempt.paymentOrderId,
        outboxEventId: decision.outboxEventId,
      });
    }

    return {
      accepted: true,
      duplicate: false,
      signatureValid: true,
      transition: decision,
    };
  }
}

@Controller('api')
export class CheckoutController {
  constructor(private readonly checkout: CheckoutService) {}

  @Get('checkout/:token')
  async getSession(@Param('token') token: string) {
    return this.checkout.getCheckoutSession(token);
  }

  @Post('checkout/:token/mock-action')
  async mockAction(@Param('token') token: string, @Body() body: unknown) {
    return this.checkout.triggerSandboxMockAction(token, body);
  }

  @Post('provider-callbacks/:providerCode/:connectionId')
  async providerCallback(
    @Param('providerCode') providerCode: string,
    @Param('connectionId') connectionId: string,
    @Req() req: Request,
    @Body() body: Record<string, unknown>,
  ) {
    const rawBody =
      (req as Request & { rawBodyString?: string }).rawBodyString ?? JSON.stringify(body ?? {});
    return this.checkout.processProviderCallback(
      providerCode,
      connectionId,
      req.headers,
      rawBody,
      body ?? {},
    );
  }
}

@Module({
  controllers: [CheckoutController],
  providers: [CheckoutService],
})
export class CheckoutModule {}
