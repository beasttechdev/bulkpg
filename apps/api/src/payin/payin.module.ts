import {
  Controller,
  HttpCode,
  Injectable,
  Module,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Prisma } from '@payorch/db';
import {
  checkOrderStatusRequestSchema,
  computeOrderFingerprint,
  createOrderRequestSchema,
  formatIstTimestamp,
  formatPaiseToDecimal,
  LEGACY_MESSAGES,
  maskMobile,
  parseAmountToPaise,
  ProviderAdapterError,
  validateRedirectUrl,
  type CheckOrderStatusSuccessResponse,
  type CreateOrderSuccessResponse,
  type PayinErrorResponse,
} from '@payorch/contracts';
import { PrismaService } from '../prisma/prisma.module';
import { PaymentVerificationService } from '../orders/payment-verification.service';
import { ApiKeysService } from '../api-keys/api-keys.module';
import { EntitlementService } from '../plans/plans.module';
import { ProviderRegistry, ProvidersService } from '../providers/providers.module';
import { RoutingService } from '../routing/routing.module';
import { QueueService } from '../queue/queue.module';
import { RateLimitService } from '../rate-limit/rate-limit.module';
import { AuditService } from '../audit/audit.module';
import {
  decryptString,
  encryptString,
  generateOpaqueToken,
  sha256Hex,
} from '../common/crypto';
import { loadAndValidateEnv } from '../config/env';

const MAX_FORM_BYTES = 16 * 1024;

interface ParsedFormResult {
  ok: true;
  fields: Record<string, string>;
}
interface ParsedFormError {
  ok: false;
  httpStatus: number;
  message: string;
}

export function parseStrictFormUrlEncoded(
  req: Request,
): ParsedFormResult | ParsedFormError {
  const contentType = (req.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.startsWith('application/x-www-form-urlencoded')) {
    return {
      ok: false,
      httpStatus: 415,
      message: 'Content-Type must be application/x-www-form-urlencoded',
    };
  }

  const rawBody = (req as Request & { rawBodyString?: string }).rawBodyString;
  if (rawBody === undefined) {
    return {
      ok: false,
      httpStatus: 400,
      message: 'Request body is required',
    };
  }

  if (Buffer.byteLength(rawBody, 'utf8') > MAX_FORM_BYTES) {
    return {
      ok: false,
      httpStatus: 413,
      message: 'Request payload exceeds maximum allowed size',
    };
  }

  const fields: Record<string, string> = {};
  if (rawBody.length === 0) {
    return { ok: true, fields };
  }

  const pairs = rawBody.split('&');
  for (const pair of pairs) {
    if (pair.length === 0) continue;
    const eqIdx = pair.indexOf('=');
    const rawKey = eqIdx === -1 ? pair : pair.slice(0, eqIdx);
    const rawVal = eqIdx === -1 ? '' : pair.slice(eqIdx + 1);

    let key: string;
    let val: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      val = decodeURIComponent(rawVal.replace(/\+/g, ' '));
    } catch {
      return {
        ok: false,
        httpStatus: 400,
        message: 'Invalid URL encoding in request body',
      };
    }

    if (Object.prototype.hasOwnProperty.call(fields, key)) {
      return {
        ok: false,
        httpStatus: 400,
        message: `Duplicate form parameter is not allowed: ${key}`,
      };
    }
    fields[key] = val;
  }

  return { ok: true, fields };
}

@Injectable()
export class PayinPublicService {
  private readonly env = loadAndValidateEnv();
  private readonly statusPollThrottle = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly apiKeys: ApiKeysService,
    private readonly entitlements: EntitlementService,
    private readonly providers: ProvidersService,
    private readonly routing: RoutingService,
    private readonly registry: ProviderRegistry,
    private readonly queue: QueueService,
    private readonly rateLimit: RateLimitService,
    private readonly audit: AuditService,
    private readonly verification: PaymentVerificationService,
  ) {}

  private buildPaymentUrl(checkoutToken: string): string {
    const base = this.env.APP_BASE_URL.replace(/\/$/, '');
    return `${base}/payment/${checkoutToken}`;
  }

  async createOrder(
    fields: Record<string, string>,
    ipAddress?: string,
  ): Promise<{ httpStatus: number; body: CreateOrderSuccessResponse | PayinErrorResponse }> {
    const parsed = createOrderRequestSchema.safeParse(fields);
    if (!parsed.success) {
      return {
        httpStatus: 400,
        body: {
          status: false,
          message: parsed.error.issues[0]?.message ?? 'Invalid request parameters',
        },
      };
    }

    const input = parsed.data;
    const apiKey = await this.apiKeys.authenticateUserToken(input.user_token);
    if (!apiKey) {
      return {
        httpStatus: 401,
        body: { status: false, message: 'Invalid or revoked API token' },
      };
    }

    const organizationId = apiKey.organizationId;
    const environment = apiKey.environment;

    const rpm = await this.entitlements.getRateLimitPerMinute(organizationId);
    const rl = await this.rateLimit.consume(`payin:create:${organizationId}:${environment}`, rpm, 60);
    if (!rl.allowed) {
      return {
        httpStatus: 429,
        body: { status: false, message: 'Rate limit exceeded. Please retry later.' },
      };
    }

    const entitlement = await this.entitlements.assertCanCreateOrder(
      organizationId,
      environment,
    );
    if (!entitlement.allowed) {
      return {
        httpStatus: entitlement.httpStatus,
        body: { status: false, message: entitlement.message },
      };
    }

    const redirectCheck = validateRedirectUrl(input.redirect_url, {
      allowedDomains: apiKey.organization.allowedRedirectDomains,
      allowLocalhostHttp:
        environment === 'SANDBOX' &&
        this.env.NODE_ENV !== 'production' &&
        this.env.ALLOW_LOCALHOST_REDIRECT_IN_SANDBOX,
    });
    if (!redirectCheck.valid) {
      return {
        httpStatus: 400,
        body: { status: false, message: redirectCheck.reason },
      };
    }

    const amountPaise = parseAmountToPaise(input.amount);
    const fingerprint = computeOrderFingerprint({
      customerMobile: input.customer_mobile,
      amountPaise,
      redirectUrl: redirectCheck.normalizedUrl,
      remark1: input.remark1,
      remark2: input.remark2,
    });

    // Idempotent check BEFORE routing or provider initialization (never double-init)
    const existing = await this.prisma.paymentOrder.findUnique({
      where: {
        organizationId_environment_merchantOrderId: {
          organizationId,
          environment,
          merchantOrderId: input.order_id,
        },
      },
    });

    if (existing) {
      return this.handleExistingIdempotentOrder(existing, fingerprint);
    }

    // Deterministic server-controlled routing engine
    const selectedRoute = await this.routing.selectRoute(organizationId, environment);
    if (!selectedRoute) {
      return {
        httpStatus: 503,
        body: {
          status: false,
          message: 'No active authorized payment provider connection available for this environment',
        },
      };
    }

    const connection = selectedRoute.connection;
    const checkoutToken = generateOpaqueToken(32);
    const checkoutTokenHash = sha256Hex(checkoutToken);
    const checkoutTokenEnc = encryptString(checkoutToken);
    const checkoutExpiresAt = new Date(
      Date.now() + this.env.CHECKOUT_TOKEN_TTL_MINUTES * 60 * 1000,
    );
    const initialNextPollAt = new Date(Date.now() + 60_000);

    let createdOrder;
    try {
      createdOrder = await this.prisma.paymentOrder.create({
        data: {
          organizationId,
          environment,
          merchantOrderId: input.order_id,
          amountPaise,
          currency: 'INR',
          customerMobileEnc: encryptString(input.customer_mobile),
          customerMobileMasked: maskMobile(input.customer_mobile),
          redirectUrl: redirectCheck.normalizedUrl,
          remark1: input.remark1,
          remark2: input.remark2,
          requestFingerprint: fingerprint,
          checkoutTokenHash,
          checkoutTokenEnc,
          checkoutExpiresAt,
          nextPollAt: initialNextPollAt,
          internalStatus: 'CREATED',
          externalTxnStatus: 'PENDING',
        },
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const raced = await this.prisma.paymentOrder.findUnique({
          where: {
            organizationId_environment_merchantOrderId: {
              organizationId,
              environment,
              merchantOrderId: input.order_id,
            },
          },
        });
        if (raced) {
          return this.handleExistingIdempotentOrder(raced, fingerprint);
        }
      }
      throw err;
    }

    const paymentUrl = this.buildPaymentUrl(checkoutToken);
    const adapter = this.registry.getAdapter(connection.providerCode);

    let initResult;
    try {
      const providerCtx = await this.providers.buildConnectionContext(
        connection,
        'create_order_checkout_init',
      );
      initResult = await adapter.initializeCheckout(providerCtx, {
        orderId: createdOrder.id,
        merchantOrderId: createdOrder.merchantOrderId,
        amountPaise,
        currency: 'INR',
        customerMobileMasked: createdOrder.customerMobileMasked,
        remark1: createdOrder.remark1,
        remark2: createdOrder.remark2,
        hostedCheckoutUrl: paymentUrl,
        callbackUrl: `${this.env.APP_BASE_URL.replace(/\/$/, '')}/api/provider-callbacks/${connection.providerCode}/${connection.id}`,
      });
    } catch (err) {
      const msg =
        err instanceof ProviderAdapterError
          ? err.message
          : 'Unable to initialize payment provider checkout';
      return {
        httpStatus: 503,
        body: { status: false, message: msg },
      };
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.routingDecision.create({
        data: {
          organizationId,
          paymentOrderId: createdOrder.id,
          environment,
          selectedConnectionId: connection.id,
          providerCode: connection.providerCode,
          connectionVersion: connection.version,
          policyVersion: 1,
          reason: selectedRoute.reason,
          candidatesJson: selectedRoute.candidates as Prisma.InputJsonValue,
        },
      });

      await tx.providerAttempt.create({
        data: {
          organizationId,
          paymentOrderId: createdOrder.id,
          providerConnectionId: connection.id,
          providerCode: connection.providerCode,
          connectionVersion: connection.version,
          providerOrderRef: initResult.providerOrderRef,
          providerCheckoutRef: initResult.providerCheckoutRef,
          status: 'CHECKOUT_READY',
          responseMetaJson: initResult.metadata as Prisma.InputJsonValue,
        },
      });

      await tx.paymentOrder.update({
        where: { id: createdOrder.id },
        data: {
          internalStatus: 'CHECKOUT_READY',
          version: { increment: 1 },
        },
      });

      await tx.orderStateTransition.create({
        data: {
          organizationId,
          paymentOrderId: createdOrder.id,
          fromStatus: 'CREATED',
          toStatus: 'CHECKOUT_READY',
          reason: `Provider checkout initialized (${connection.providerCode})`,
          actorType: 'API',
          actorId: apiKey.id,
        },
      });

      await tx.outboxEvent.create({
        data: {
          organizationId,
          aggregateType: 'PaymentOrder',
          aggregateId: createdOrder.id,
          eventType: 'ORDER_CHECKOUT_CREATED',
          payloadJson: {
            paymentOrderId: createdOrder.id,
            merchantOrderId: createdOrder.merchantOrderId,
            providerCode: connection.providerCode,
          },
        },
      });
    });

    await this.entitlements.incrementOrderUsage(
      organizationId,
      environment,
      entitlement.periodKey,
    );

    await this.audit.record({
      organizationId,
      actorScope: 'API_KEY',
      action: 'payin.order_created',
      targetType: 'PaymentOrder',
      targetId: createdOrder.id,
      metadata: {
        merchantOrderId: createdOrder.merchantOrderId,
        environment,
        providerCode: connection.providerCode,
        amountPaise: amountPaise.toString(),
      },
      ipAddress,
    });

    return {
      httpStatus: 200,
      body: {
        status: true,
        message: LEGACY_MESSAGES.ORDER_CREATED,
        result: {
          orderId: createdOrder.merchantOrderId,
          payment_url: paymentUrl,
        },
      },
    };
  }

  private async handleExistingIdempotentOrder(
    existing: {
      id: string;
      organizationId: string;
      environment: 'SANDBOX' | 'LIVE';
      merchantOrderId: string;
      requestFingerprint: string;
      checkoutTokenEnc: string;
      internalStatus: string;
    },
    incomingFingerprint: string,
  ): Promise<{ httpStatus: number; body: CreateOrderSuccessResponse | PayinErrorResponse }> {
    if (existing.requestFingerprint !== incomingFingerprint) {
      return {
        httpStatus: 409,
        body: {
          status: false,
          message: 'Order ID already exists with different parameters',
        },
      };
    }

    const token = decryptString(existing.checkoutTokenEnc);
    return {
      httpStatus: 200,
      body: {
        status: true,
        message: LEGACY_MESSAGES.ORDER_CREATED,
        result: {
          orderId: existing.merchantOrderId,
          payment_url: this.buildPaymentUrl(token),
        },
      },
    };
  }

  async checkOrderStatus(
    fields: Record<string, string>,
  ): Promise<{
    httpStatus: number;
    body: CheckOrderStatusSuccessResponse | PayinErrorResponse;
  }> {
    const parsed = checkOrderStatusRequestSchema.safeParse(fields);
    if (!parsed.success) {
      return {
        httpStatus: 400,
        body: {
          status: false,
          message: parsed.error.issues[0]?.message ?? 'Invalid request parameters',
        },
      };
    }

    const apiKey = await this.apiKeys.authenticateUserToken(parsed.data.user_token);
    if (!apiKey) {
      return {
        httpStatus: 401,
        body: { status: false, message: 'Invalid or revoked API token' },
      };
    }

    const rpm = await this.entitlements.getRateLimitPerMinute(apiKey.organizationId);
    const rl = await this.rateLimit.consume(
      `payin:status:${apiKey.organizationId}:${apiKey.environment}`,
      Math.max(rpm, 60),
      60,
    );
    if (!rl.allowed) {
      return {
        httpStatus: 429,
        body: { status: false, message: 'Rate limit exceeded. Please retry later.' },
      };
    }

    // Existing orders remain trackable even when subscription plan expires or provider disconnects
    const orderKey = {
      organizationId_environment_merchantOrderId: {
        organizationId: apiKey.organizationId,
        environment: apiKey.environment,
        merchantOrderId: parsed.data.order_id,
      },
    };
    let order = await this.prisma.paymentOrder.findUnique({ where: orderKey });
    // Real providers are asked right away (at most once in ten seconds), so the answer is current
    if (order && (await this.verification.verify(order.id))) {
      order = await this.prisma.paymentOrder.findUnique({ where: orderKey });
    }

    if (!order) {
      return {
        httpStatus: 404,
        body: { status: false, message: 'Order Not Found' },
      };
    }

    if (
      order.internalStatus === 'CHECKOUT_READY' ||
      order.internalStatus === 'PENDING'
    ) {
      const lastQueued = this.statusPollThrottle.get(order.id) ?? 0;
      if (Date.now() - lastQueued > 15_000) {
        this.statusPollThrottle.set(order.id, Date.now());
        await this.queue.enqueue('order-status-verify', 'verify-order', {
          organizationId: order.organizationId,
          paymentOrderId: order.id,
        });
      }
    }

    const txnStatus = order.externalTxnStatus;
    const message =
      txnStatus === 'SUCCESS'
        ? LEGACY_MESSAGES.TXN_SUCCESS
        : txnStatus === 'FAILED'
          ? LEGACY_MESSAGES.TXN_FAILED
          : LEGACY_MESSAGES.TXN_PENDING;

    const result: CheckOrderStatusSuccessResponse['result'] = {
      txnStatus,
      orderId: order.merchantOrderId,
      amount: formatPaiseToDecimal(order.amountPaise),
      date: formatIstTimestamp(order.verifiedAt ?? order.createdAt),
    };

    if (txnStatus === 'SUCCESS' && order.verifiedUtr) {
      result.utr = order.verifiedUtr;
    }

    return {
      httpStatus: 200,
      body: {
        status: true,
        message,
        result,
      },
    };
  }
}

@Controller('api')
export class PayinPublicController {
  constructor(private readonly payin: PayinPublicService) {}

  @Post('create-order')
  @HttpCode(200)
  async createOrder(@Req() req: Request, @Res() res: Response) {
    const parsed = parseStrictFormUrlEncoded(req);
    if (!parsed.ok) {
      res.status(parsed.httpStatus).json({ status: false, message: parsed.message });
      return;
    }
    const result = await this.payin.createOrder(parsed.fields, req.ip);
    res.status(result.httpStatus).json(result.body);
  }

  @Post('check-order-status')
  @HttpCode(200)
  async checkOrderStatus(@Req() req: Request, @Res() res: Response) {
    const parsed = parseStrictFormUrlEncoded(req);
    if (!parsed.ok) {
      res.status(parsed.httpStatus).json({ status: false, message: parsed.message });
      return;
    }
    const result = await this.payin.checkOrderStatus(parsed.fields);
    res.status(result.httpStatus).json(result.body);
  }
}

@Module({
  controllers: [PayinPublicController],
  providers: [PayinPublicService],
})
export class PayinPublicApiModule {}
