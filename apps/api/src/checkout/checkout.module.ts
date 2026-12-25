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
  Res,
  ServiceUnavailableException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { formatIstTimestamp, formatPaiseToFixed, ProviderAdapterError } from '@payorch/contracts';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.module';
import { ProviderRegistry, ProvidersService } from '../providers/providers.module';
import { OrderStateMachineService } from '../orders/order-state-machine.service';
import { PaymentVerificationService } from '../orders/payment-verification.service';
import { RateLimitService } from '../rate-limit/rate-limit.module';
import { loadAndValidateEnv } from '../config/env';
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

const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

@Injectable()
export class CheckoutService {
  private readonly env = loadAndValidateEnv();

  constructor(
    private readonly prisma: PrismaService,
    private readonly providers: ProvidersService,
    private readonly registry: ProviderRegistry,
    private readonly stateMachine: OrderStateMachineService,
    private readonly webhooks: WebhooksService,
    private readonly queue: QueueService,
    private readonly verification: PaymentVerificationService,
    private readonly rateLimit: RateLimitService,
  ) {}

  private findSessionOrder(rawToken: string) {
    return this.prisma.paymentOrder.findUnique({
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
  }

  async getCheckoutSession(rawToken: string) {
    if (!rawToken || rawToken.length < 16 || rawToken.length > 128) {
      throw new NotFoundException('Checkout session not found');
    }

    let order = await this.findSessionOrder(rawToken);
    // Once the customer went to pay, or time is up, the provider knows more than we do
    const first = order?.attempts[0];
    if (
      order &&
      this.verification.isReal(first?.providerCode) &&
      (first?.status === 'CUSTOMER_REDIRECTED' || order.checkoutExpiresAt.getTime() < Date.now()) &&
      (await this.verification.verify(order.id))
    ) {
      order = await this.findSessionOrder(rawToken);
    }

    if (!order) {
      throw new NotFoundException('Checkout session not found');
    }

    const isExpired =
      order.checkoutExpiresAt.getTime() < Date.now() &&
      (order.internalStatus === 'CREATED' ||
        order.internalStatus === 'CHECKOUT_READY' ||
        order.internalStatus === 'PENDING');

    const realProvider = this.verification.isReal(order.attempts[0]?.providerCode);
    // A real payment may still arrive: such an order expires only after the provider was asked
    if (isExpired && !realProvider) {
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
      canPay: realProvider && !isTerminal && !isExpired && order.internalStatus !== 'REVIEW_REQUIRED',
      paymentStarted: latestAttempt?.status === 'CUSTOMER_REDIRECTED',
    };
  }

  /** Opens the provider's own payment page for the customer. Returns the form their browser has to post there. */
  async startPayment(rawToken: string) {
    if (!TOKEN_RE.test(rawToken)) throw new NotFoundException('Checkout session not found');
    const limit = await this.rateLimit.consume(`checkout:start:${sha256Hex(rawToken)}`, 10, 60);
    if (!limit.allowed) {
      throw new HttpException('Please wait a minute before you try again.', HttpStatus.TOO_MANY_REQUESTS);
    }
    const order = await this.findSessionOrder(rawToken);
    const attempt = order?.attempts[0];
    if (!order || !attempt) throw new NotFoundException('Checkout session not found');
    if (order.internalStatus !== 'CHECKOUT_READY' && order.internalStatus !== 'PENDING') {
      throw new BadRequestException('This payment is already closed');
    }
    if (order.checkoutExpiresAt.getTime() < Date.now()) {
      throw new GoneException('This payment link has expired');
    }
    const adapter = this.registry.getAdapter(attempt.providerCode);
    if (!adapter.createCustomerSession) {
      throw new BadRequestException('This provider has no payment page');
    }
    const connection = attempt.providerConnection;
    if (connection.status !== 'ACTIVE' || connection.deletedAt) {
      throw new ServiceUnavailableException('The merchant cannot take payments right now');
    }

    // Marked first: if anything breaks after the page opened, the scheduled check still knows about it
    await this.prisma.providerAttempt.update({
      where: { id: attempt.id },
      data: { status: 'CUSTOMER_REDIRECTED' },
    });
    try {
      const ctx = await this.providers.buildConnectionContext(connection, 'customer_payment_page');
      const base = this.env.APP_BASE_URL.replace(/\/$/, '');
      return await adapter.createCustomerSession(ctx, {
        providerOrderRef: attempt.providerOrderRef,
        amountPaise: order.amountPaise,
        returnUrl: `${base}/api/provider-callbacks/${attempt.providerCode}/${connection.id}/return/${rawToken}`,
      });
    } catch (err) {
      if (!(err instanceof ProviderAdapterError)) throw err;
      console.warn(
        `[checkout] payment page not opened for order ${order.id}: ${err.category} ${JSON.stringify(err.details)}`,
      );
      throw new ServiceUnavailableException('The payment page could not be opened');
    }
  }

  /** The customer's browser comes back from the provider. Whatever it carries, they end up on their own payment page. */
  async customerReturned(
    providerCode: string,
    connectionId: string,
    token: string,
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
    body: Record<string, unknown>,
  ): Promise<string> {
    try {
      await this.processProviderCallback(providerCode, connectionId, headers, rawBody, body);
    } catch (err) {
      console.warn(`[checkout] return from ${connectionId} not processed: ${err instanceof Error ? err.name : 'error'}`);
    }
    return `${this.env.APP_BASE_URL.replace(/\/$/, '')}${TOKEN_RE.test(token) ? `/payment/${token}` : '/'}`;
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

/** Providers send JSON or a form. A form with a repeated field is ambiguous and is treated as empty. */
function callbackBody(req: Request): { rawBody: string; body: Record<string, unknown> } {
  const json = (req.body ?? {}) as Record<string, unknown>;
  const rawBody = (req as Request & { rawBodyString?: string }).rawBodyString ?? JSON.stringify(json);
  if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/x-www-form-urlencoded')) {
    return { rawBody, body: json };
  }
  const pairs = [...new URLSearchParams(rawBody)];
  const body = Object.fromEntries(pairs);
  return { rawBody, body: Object.keys(body).length === pairs.length ? body : {} };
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

  @Post('checkout/:token/start')
  async start(@Param('token') token: string) {
    return this.checkout.startPayment(token);
  }

  @Post('provider-callbacks/:providerCode/:connectionId/return/:token')
  async customerReturn(
    @Param('providerCode') providerCode: string,
    @Param('connectionId') connectionId: string,
    @Param('token') token: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const { rawBody, body } = callbackBody(req);
    const url = await this.checkout.customerReturned(providerCode, connectionId, token, req.headers, rawBody, body);
    res.redirect(HttpStatus.SEE_OTHER, url);
  }

  @Post('provider-callbacks/:providerCode/:connectionId')
  async providerCallback(
    @Param('providerCode') providerCode: string,
    @Param('connectionId') connectionId: string,
    @Req() req: Request,
  ) {
    const { rawBody, body } = callbackBody(req);
    return this.checkout.processProviderCallback(
      providerCode,
      connectionId,
      req.headers,
      rawBody,
      body,
    );
  }
}

@Module({
  controllers: [CheckoutController],
  providers: [CheckoutService],
})
export class CheckoutModule {}
