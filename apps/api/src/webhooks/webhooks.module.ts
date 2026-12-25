import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Global,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Environment, Prisma } from '@payorch/db';
import {
  assertSafeOutboundUrl,
  assertSafeOutboundUrlSyntax,
  buildSignedWebhookRequest,
  formatPaiseToDecimal,
  PERMISSIONS,
  type LegacyTxnStatus,
} from '@payorch/contracts';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.module';
import { SecretVaultService } from '../vault/vault.module';
import {
  MerchantAuthGuard,
  PermissionsGuard,
  RequirePermissions,
  type RequestWithAuth,
} from '../rbac/rbac.module';
import { decryptString, generateOpaqueToken } from '../common/crypto';
import { loadAndValidateEnv } from '../config/env';
import { z } from 'zod';

const createWebhookSchema = z.object({
  environment: z.enum(['SANDBOX', 'LIVE']),
  url: z.string().min(8).max(1024),
  isActive: z.boolean().optional().default(true),
});

const patchWebhookSchema = z.object({
  isActive: z.boolean().optional(),
  url: z.string().min(8).max(1024).optional(),
});

const RETRY_DELAYS_SECONDS = [30, 120, 600, 1800];
const CIRCUIT_BREAKER_THRESHOLD = 5;
const CIRCUIT_BREAKER_COOLDOWN_MS = 5 * 60 * 1000;

function redactSnippet(text: string): string {
  return text
    .replace(/(bearer\s+[a-z0-9._-]+|tok_(test|live)_[a-z0-9_-]+|whsec_[a-z0-9_-]+)/gi, '[REDACTED]')
    .slice(0, 512);
}

@Injectable()
export class WebhooksService {
  private readonly env = loadAndValidateEnv();

  constructor(
    private readonly prisma: PrismaService,
    private readonly vault: SecretVaultService,
    private readonly audit: AuditService,
  ) {}

  private allowLocalhostHttp(environment: Environment): boolean {
    return (
      environment === 'SANDBOX' &&
      this.env.NODE_ENV !== 'production' &&
      this.env.ALLOW_LOCALHOST_REDIRECT_IN_SANDBOX
    );
  }

  async listEndpoints(organizationId: string) {
    const endpoints = await this.prisma.webhookEndpoint.findMany({
      where: { organizationId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    return endpoints.map((e) => ({
      id: e.id,
      environment: e.environment,
      url: e.url,
      isActive: e.isActive,
      verifiedAt: e.verifiedAt,
      circuitState: e.circuitState,
      consecutiveFailures: e.consecutiveFailures,
      circuitOpenUntil: e.circuitOpenUntil,
      signingSecretMasked: 'whsec_••••••••••••',
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
    }));
  }

  async createEndpoint(
    organizationId: string,
    actorUserId: string,
    body: unknown,
    ipAddress?: string,
  ) {
    const parsed = createWebhookSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Invalid webhook input');
    }
    const { environment, url, isActive } = parsed.data;
    const allowLocal = this.allowLocalhostHttp(environment as Environment);
    const urlCheck = assertSafeOutboundUrlSyntax(url, { allowLocalhostHttp: allowLocal });
    if (!urlCheck.safe) {
      throw new BadRequestException(`Webhook URL rejected: ${urlCheck.reason}`);
    }

    const rawSecret = `whsec_${generateOpaqueToken(24)}`;
    const endpoint = await this.prisma.webhookEndpoint.create({
      data: {
        organizationId,
        environment: environment as Environment,
        url: urlCheck.normalizedUrl,
        signingSecretEnc: 'vault-pending',
        isActive,
      },
    });

    const stored = await this.vault.storeSecret({
      organizationId,
      environment: environment as Environment,
      ownerType: 'WEBHOOK_ENDPOINT',
      ownerId: endpoint.id,
      plaintext: rawSecret,
      actorUserId,
      actorScope: 'MERCHANT',
      ipAddress,
    });

    await this.prisma.webhookEndpoint.update({
      where: { id: endpoint.id },
      data: { signingSecretEnc: stored.ciphertextEnc },
    });

    await this.audit.record({
      organizationId,
      actorUserId,
      actorScope: 'MERCHANT',
      action: 'webhook_endpoint.created',
      targetType: 'WebhookEndpoint',
      targetId: endpoint.id,
      metadata: { environment, url: endpoint.url },
      ipAddress,
    });

    return {
      id: endpoint.id,
      environment: endpoint.environment,
      url: endpoint.url,
      isActive: endpoint.isActive,
      signingSecretOnce: rawSecret,
      warning: 'Save this webhook signing secret now. It will not be displayed again.',
      createdAt: endpoint.createdAt,
    };
  }

  async updateEndpoint(
    organizationId: string,
    actorUserId: string,
    endpointId: string,
    body: unknown,
    ipAddress?: string,
  ) {
    const parsed = patchWebhookSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException('Invalid webhook update');
    }
    const ep = await this.prisma.webhookEndpoint.findFirst({
      where: { id: endpointId, organizationId, deletedAt: null },
    });
    if (!ep) throw new NotFoundException('Webhook endpoint not found');

    let nextUrl = ep.url;
    if (parsed.data.url) {
      const check = assertSafeOutboundUrlSyntax(parsed.data.url, {
        allowLocalhostHttp: this.allowLocalhostHttp(ep.environment),
      });
      if (!check.safe) throw new BadRequestException(`Webhook URL rejected: ${check.reason}`);
      nextUrl = check.normalizedUrl;
    }

    const updated = await this.prisma.webhookEndpoint.update({
      where: { id: ep.id },
      data: {
        url: nextUrl,
        ...(parsed.data.isActive !== undefined ? { isActive: parsed.data.isActive } : {}),
        ...(parsed.data.isActive === true
          ? { circuitState: 'CLOSED', consecutiveFailures: 0, circuitOpenUntil: null }
          : {}),
      },
    });

    await this.audit.record({
      organizationId,
      actorUserId,
      actorScope: 'MERCHANT',
      action: 'webhook_endpoint.updated',
      targetType: 'WebhookEndpoint',
      targetId: ep.id,
      metadata: { isActive: updated.isActive },
      ipAddress,
    });

    return {
      id: updated.id,
      url: updated.url,
      isActive: updated.isActive,
      circuitState: updated.circuitState,
    };
  }

  async rotateSecret(
    organizationId: string,
    actorUserId: string,
    endpointId: string,
    ipAddress?: string,
  ) {
    const ep = await this.prisma.webhookEndpoint.findFirst({
      where: { id: endpointId, organizationId, deletedAt: null },
    });
    if (!ep) {
      throw new NotFoundException('Webhook endpoint not found');
    }
    const rawSecret = `whsec_${generateOpaqueToken(24)}`;
    const stored = await this.vault.storeSecret({
      organizationId,
      environment: ep.environment,
      ownerType: 'WEBHOOK_ENDPOINT',
      ownerId: ep.id,
      plaintext: rawSecret,
      actorUserId,
      actorScope: 'MERCHANT',
      ipAddress,
    });

    await this.prisma.webhookEndpoint.update({
      where: { id: ep.id },
      data: { signingSecretEnc: stored.ciphertextEnc },
    });

    await this.audit.record({
      organizationId,
      actorUserId,
      actorScope: 'MERCHANT',
      action: 'webhook_endpoint.secret_rotated',
      targetType: 'WebhookEndpoint',
      targetId: ep.id,
      metadata: { environment: ep.environment, keyVersion: stored.keyVersion },
      ipAddress,
    });

    return {
      id: ep.id,
      signingSecretOnce: rawSecret,
      warning: 'Save this rotated webhook signing secret now. It will not be displayed again.',
    };
  }

  async deleteEndpoint(
    organizationId: string,
    actorUserId: string,
    endpointId: string,
    ipAddress?: string,
  ) {
    const ep = await this.prisma.webhookEndpoint.findFirst({
      where: { id: endpointId, organizationId, deletedAt: null },
    });
    if (!ep) {
      throw new NotFoundException('Webhook endpoint not found');
    }
    await this.vault.revokeSecret({
      organizationId,
      ownerType: 'WEBHOOK_ENDPOINT',
      ownerId: ep.id,
      actorUserId,
      actorScope: 'MERCHANT',
      ipAddress,
    });
    await this.prisma.webhookEndpoint.update({
      where: { id: ep.id },
      data: { isActive: false, deletedAt: new Date() },
    });
    await this.audit.record({
      organizationId,
      actorUserId,
      actorScope: 'MERCHANT',
      action: 'webhook_endpoint.deleted',
      targetType: 'WebhookEndpoint',
      targetId: ep.id,
      ipAddress,
    });
    return { deleted: true };
  }

  async listDeliveries(organizationId: string) {
    const deliveries = await this.prisma.webhookDeliveryAttempt.findMany({
      where: { organizationId },
      include: {
        webhookEndpoint: { select: { url: true, environment: true } },
        paymentOrder: { select: { merchantOrderId: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return deliveries.map((d) => ({
      id: d.id,
      eventId: d.eventId,
      orderId: d.paymentOrder.merchantOrderId,
      url: d.webhookEndpoint.url,
      environment: d.webhookEndpoint.environment,
      status: d.status,
      responseStatus: d.responseStatus,
      latencyMs: d.latencyMs,
      errorCategory: d.errorCategory,
      attemptNumber: d.attemptNumber,
      nextRetryAt: d.nextRetryAt,
      deadLetteredAt: d.deadLetteredAt,
      isTestEvent: d.isTestEvent,
      createdAt: d.createdAt,
    }));
  }

  /**
   * Executes a single SSRF-safe outbound HTTP POST with redirect blocking and strict 5s timeout.
   */
  async deliverAttemptNow(attemptId: string): Promise<{
    delivered: boolean;
    statusCode: number | null;
    latencyMs: number;
    errorCategory?: string;
  }> {
    const attempt = await this.prisma.webhookDeliveryAttempt.findUnique({
      where: { id: attemptId },
      include: { webhookEndpoint: true },
    });
    if (!attempt) {
      throw new NotFoundException('Webhook delivery attempt not found');
    }

    const ep = attempt.webhookEndpoint;
    if (
      ep.circuitState === 'OPEN' &&
      ep.circuitOpenUntil &&
      ep.circuitOpenUntil.getTime() > Date.now()
    ) {
      await this.prisma.webhookDeliveryAttempt.update({
        where: { id: attempt.id },
        data: {
          status: 'FAILED',
          errorCategory: 'CIRCUIT_OPEN',
          nextRetryAt: ep.circuitOpenUntil,
        },
      });
      return { delivered: false, statusCode: null, latencyMs: 0, errorCategory: 'CIRCUIT_OPEN' };
    }

    const allowLocal = this.allowLocalhostHttp(ep.environment);
    const ssrfCheck = await assertSafeOutboundUrl(ep.url, { allowLocalhostHttp: allowLocal });
    if (!ssrfCheck.safe) {
      await this.prisma.webhookDeliveryAttempt.update({
        where: { id: attempt.id },
        data: {
          status: 'FAILED',
          errorCategory: 'SSRF_BLOCKED',
          responseBodySnippet: ssrfCheck.reason,
          deadLetteredAt: new Date(),
        },
      });
      return { delivered: false, statusCode: null, latencyMs: 0, errorCategory: 'SSRF_BLOCKED' };
    }

    const started = Date.now();
    try {
      const res = await fetch(ssrfCheck.normalizedUrl, {
        method: 'POST',
        headers: attempt.requestHeadersJson as Record<string, string>,
        body: attempt.requestBody,
        redirect: 'manual', // Prevent redirect-based SSRF
        signal: AbortSignal.timeout(5000),
      });
      const latencyMs = Date.now() - started;

      if (res.status >= 300 && res.status < 400) {
        return this.recordFailure(attempt.id, ep.id, attempt.attemptNumber, {
          statusCode: res.status,
          latencyMs,
          errorCategory: 'REDIRECT_BLOCKED',
          snippet: 'HTTP redirects are disabled on outbound webhooks for SSRF safety',
        });
      }

      const rawText = await res.text().catch(() => '');
      const snippet = redactSnippet(rawText);

      if (res.status >= 200 && res.status < 300) {
        await this.prisma.$transaction([
          this.prisma.webhookDeliveryAttempt.update({
            where: { id: attempt.id },
            data: {
              status: 'DELIVERED',
              responseStatus: res.status,
              responseBodySnippet: snippet,
              latencyMs,
              errorCategory: null,
              nextRetryAt: null,
            },
          }),
          this.prisma.webhookEndpoint.update({
            where: { id: ep.id },
            data: {
              verifiedAt: ep.verifiedAt ?? new Date(),
              circuitState: 'CLOSED',
              consecutiveFailures: 0,
              circuitOpenUntil: null,
            },
          }),
        ]);
        return { delivered: true, statusCode: res.status, latencyMs };
      }

      const category = res.status === 429 ? 'THROTTLED' : 'NON_2XX_RESPONSE';
      return this.recordFailure(attempt.id, ep.id, attempt.attemptNumber, {
        statusCode: res.status,
        latencyMs,
        errorCategory: category,
        snippet,
      });
    } catch (err) {
      const latencyMs = Date.now() - started;
      const isTimeout = err instanceof Error && err.name === 'TimeoutError';
      return this.recordFailure(attempt.id, ep.id, attempt.attemptNumber, {
        statusCode: null,
        latencyMs,
        errorCategory: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
        snippet: isTimeout ? 'Connection or read timeout (5000ms)' : 'Outbound connection failed',
      });
    }
  }

  private async recordFailure(
    attemptId: string,
    endpointId: string,
    attemptNumber: number,
    info: {
      statusCode: number | null;
      latencyMs: number;
      errorCategory: string;
      snippet: string;
    },
  ) {
    const retryDelaySec = RETRY_DELAYS_SECONDS[attemptNumber - 1];
    const jitterMs = Math.floor(Math.random() * 5000);
    const nextRetryAt =
      retryDelaySec !== undefined ? new Date(Date.now() + retryDelaySec * 1000 + jitterMs) : null;
    const deadLetteredAt = nextRetryAt === null ? new Date() : null;

    const ep = await this.prisma.webhookEndpoint.findUnique({ where: { id: endpointId } });
    const nextFailCount = (ep?.consecutiveFailures ?? 0) + 1;
    const tripCircuit = nextFailCount >= CIRCUIT_BREAKER_THRESHOLD;

    await this.prisma.$transaction([
      this.prisma.webhookDeliveryAttempt.update({
        where: { id: attemptId },
        data: {
          status: 'FAILED',
          responseStatus: info.statusCode,
          responseBodySnippet: info.snippet,
          latencyMs: info.latencyMs,
          errorCategory: info.errorCategory,
          nextRetryAt,
          deadLetteredAt,
        },
      }),
      this.prisma.webhookEndpoint.update({
        where: { id: endpointId },
        data: {
          consecutiveFailures: nextFailCount,
          ...(tripCircuit
            ? {
                circuitState: 'OPEN',
                circuitOpenUntil: new Date(Date.now() + CIRCUIT_BREAKER_COOLDOWN_MS),
              }
            : {}),
        },
      }),
    ]);

    return {
      delivered: false,
      statusCode: info.statusCode,
      latencyMs: info.latencyMs,
      errorCategory: info.errorCategory,
    };
  }

  /**
   * Creates unique deduped delivery rows from authoritative PaymentOrder state and dispatches immediately.
   * Exact 6-field form-encoded body: status, order_id, customer_mobile, amount, remark1, remark2.
   */
  async dispatchWebhooksForOrder(orderId: string, eventId: string) {
    const order = await this.prisma.paymentOrder.findUnique({ where: { id: orderId } });
    if (!order) return [];

    // SUCCESS webhook only from VERIFIED_SUCCESS
    if (order.externalTxnStatus === 'SUCCESS' && order.internalStatus !== 'VERIFIED_SUCCESS') {
      return [];
    }

    const endpoints = await this.prisma.webhookEndpoint.findMany({
      where: {
        organizationId: order.organizationId,
        environment: order.environment,
        isActive: true,
        deletedAt: null,
      },
    });

    const customerMobile = decryptString(order.customerMobileEnc);
    const results: Array<{ attemptId: string; delivered: boolean; statusCode: number | null }> = [];

    for (const ep of endpoints) {
      const secretRec = await this.vault.readSecret({
        organizationId: order.organizationId,
        environment: order.environment,
        ownerType: 'WEBHOOK_ENDPOINT',
        ownerId: ep.id,
        fallbackCiphertext: ep.signingSecretEnc,
        reason: 'webhook_signing',
      });
      if (!secretRec) continue;

      const dedupeKey = `${order.organizationId}:${eventId}:${ep.id}`;
      const existing = await this.prisma.webhookDeliveryAttempt.findUnique({
        where: { dedupeKey },
      });
      if (existing) continue;

      const signed = buildSignedWebhookRequest({
        eventId,
        signingSecret: secretRec.plaintext,
        payload: {
          status: order.externalTxnStatus as LegacyTxnStatus,
          order_id: order.merchantOrderId,
          customer_mobile: customerMobile,
          amount: formatPaiseToDecimal(order.amountPaise),
          remark1: order.remark1,
          remark2: order.remark2,
        },
      });

      const attempt = await this.prisma.webhookDeliveryAttempt.create({
        data: {
          organizationId: order.organizationId,
          webhookEndpointId: ep.id,
          paymentOrderId: order.id,
          eventId,
          dedupeKey,
          requestHeadersJson: signed.headers as Prisma.InputJsonValue,
          requestBody: signed.rawBody,
          status: 'PENDING',
          attemptNumber: 1,
        },
      });

      const delivery = await this.deliverAttemptNow(attempt.id);
      results.push({
        attemptId: attempt.id,
        delivered: delivery.delivered,
        statusCode: delivery.statusCode,
      });
    }

    return results;
  }

  /**
   * Sends an explicit sandbox/test webhook event without mutating real payment orders.
   */
  async sendTestEvent(
    organizationId: string,
    actorUserId: string,
    endpointId: string,
    ipAddress?: string,
  ) {
    const ep = await this.prisma.webhookEndpoint.findFirst({
      where: { id: endpointId, organizationId, deletedAt: null },
    });
    if (!ep) throw new NotFoundException('Webhook endpoint not found');

    const sampleOrder = await this.prisma.paymentOrder.findFirst({
      where: { organizationId, environment: ep.environment },
      orderBy: { createdAt: 'desc' },
    });
    if (!sampleOrder) {
      throw new BadRequestException(
        'Create at least one sandbox order before sending a test webhook event',
      );
    }

    const secretRec = await this.vault.readSecret({
      organizationId,
      environment: ep.environment,
      ownerType: 'WEBHOOK_ENDPOINT',
      ownerId: ep.id,
      fallbackCiphertext: ep.signingSecretEnc,
      reason: 'webhook_test_event',
    });
    if (!secretRec) throw new BadRequestException('Webhook signing secret is unavailable');

    const eventId = `evt_test_${generateOpaqueToken(8)}`;
    const signed = buildSignedWebhookRequest({
      eventId,
      signingSecret: secretRec.plaintext,
      payload: {
        status: 'SUCCESS',
        order_id: `TEST_${sampleOrder.merchantOrderId}`,
        customer_mobile: '9876543210',
        amount: '1',
        remark1: 'sandbox-test-webhook',
        remark2: 'not-a-live-payment',
      },
    });

    const attempt = await this.prisma.webhookDeliveryAttempt.create({
      data: {
        organizationId,
        webhookEndpointId: ep.id,
        paymentOrderId: sampleOrder.id,
        eventId,
        dedupeKey: `${organizationId}:${eventId}:${ep.id}`,
        requestHeadersJson: signed.headers as Prisma.InputJsonValue,
        requestBody: signed.rawBody,
        status: 'PENDING',
        attemptNumber: 1,
        isTestEvent: true,
      },
    });

    const delivery = await this.deliverAttemptNow(attempt.id);

    await this.audit.record({
      organizationId,
      actorUserId,
      actorScope: 'MERCHANT',
      action: 'webhook_endpoint.test_sent',
      targetType: 'WebhookEndpoint',
      targetId: ep.id,
      metadata: { delivered: delivery.delivered, statusCode: delivery.statusCode },
      ipAddress,
    });

    return { attemptId: attempt.id, eventId, ...delivery };
  }

  /**
   * Replays a recorded webhook delivery with explicit permission & audit trail.
   */
  async replayDelivery(
    organizationId: string,
    actorUserId: string,
    deliveryId: string,
    ipAddress?: string,
  ) {
    const original = await this.prisma.webhookDeliveryAttempt.findFirst({
      where: { id: deliveryId, organizationId },
      include: { webhookEndpoint: true },
    });
    if (!original) throw new NotFoundException('Webhook delivery not found');
    if (original.webhookEndpoint.deletedAt) {
      throw new BadRequestException('Cannot replay delivery for a deleted endpoint');
    }

    const secretRec = await this.vault.readSecret({
      organizationId,
      environment: original.webhookEndpoint.environment,
      ownerType: 'WEBHOOK_ENDPOINT',
      ownerId: original.webhookEndpointId,
      fallbackCiphertext: original.webhookEndpoint.signingSecretEnc,
      reason: 'webhook_replay',
    });
    if (!secretRec) throw new BadRequestException('Webhook signing secret unavailable');

    // Re-sign with fresh timestamp while preserving the original stable eventId & raw body!
    const parsedBody = new URLSearchParams(original.requestBody);
    const reSigned = buildSignedWebhookRequest({
      eventId: original.eventId,
      signingSecret: secretRec.plaintext,
      payload: {
        status: (parsedBody.get('status') ?? 'PENDING') as LegacyTxnStatus,
        order_id: parsedBody.get('order_id') ?? '',
        customer_mobile: parsedBody.get('customer_mobile') ?? '',
        amount: parsedBody.get('amount') ?? '1',
        remark1: parsedBody.get('remark1') ?? '',
        remark2: parsedBody.get('remark2') ?? '',
      },
    });

    const replayAttempt = await this.prisma.webhookDeliveryAttempt.create({
      data: {
        organizationId,
        webhookEndpointId: original.webhookEndpointId,
        paymentOrderId: original.paymentOrderId,
        eventId: original.eventId,
        requestHeadersJson: reSigned.headers as Prisma.InputJsonValue,
        requestBody: reSigned.rawBody,
        status: 'PENDING',
        attemptNumber: original.attemptNumber + 1,
        isTestEvent: original.isTestEvent,
      },
    });

    const result = await this.deliverAttemptNow(replayAttempt.id);

    await this.audit.record({
      organizationId,
      actorUserId,
      actorScope: 'MERCHANT',
      action: 'webhook_delivery.replayed',
      targetType: 'WebhookDeliveryAttempt',
      targetId: replayAttempt.id,
      metadata: {
        originalAttemptId: original.id,
        eventId: original.eventId,
        delivered: result.delivered,
      },
      ipAddress,
    });

    return { replayAttemptId: replayAttempt.id, eventId: original.eventId, ...result };
  }
}

@Controller('api/v1/webhooks')
@UseGuards(MerchantAuthGuard, PermissionsGuard)
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  @Get('endpoints')
  @RequirePermissions(PERMISSIONS.WEBHOOKS_READ)
  async list(@Req() req: RequestWithAuth) {
    const endpoints = await this.webhooks.listEndpoints(req.merchantAuth!.organizationId);
    return { endpoints };
  }

  @Post('endpoints')
  @RequirePermissions(PERMISSIONS.WEBHOOKS_MANAGE)
  async create(@Req() req: RequestWithAuth, @Body() body: unknown) {
    const endpoint = await this.webhooks.createEndpoint(
      req.merchantAuth!.organizationId,
      req.merchantAuth!.userId,
      body,
      req.ip,
    );
    return { endpoint };
  }

  @Patch('endpoints/:id')
  @RequirePermissions(PERMISSIONS.WEBHOOKS_MANAGE)
  async update(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.webhooks.updateEndpoint(
      req.merchantAuth!.organizationId,
      req.merchantAuth!.userId,
      id,
      body,
      req.ip,
    );
  }

  @Post('endpoints/:id/rotate-secret')
  @RequirePermissions(PERMISSIONS.WEBHOOKS_MANAGE)
  async rotate(@Req() req: RequestWithAuth, @Param('id') id: string) {
    return this.webhooks.rotateSecret(
      req.merchantAuth!.organizationId,
      req.merchantAuth!.userId,
      id,
      req.ip,
    );
  }

  @Post('endpoints/:id/test')
  @RequirePermissions(PERMISSIONS.WEBHOOKS_MANAGE)
  async sendTest(@Req() req: RequestWithAuth, @Param('id') id: string) {
    return this.webhooks.sendTestEvent(
      req.merchantAuth!.organizationId,
      req.merchantAuth!.userId,
      id,
      req.ip,
    );
  }

  @Delete('endpoints/:id')
  @RequirePermissions(PERMISSIONS.WEBHOOKS_MANAGE)
  async remove(@Req() req: RequestWithAuth, @Param('id') id: string) {
    return this.webhooks.deleteEndpoint(
      req.merchantAuth!.organizationId,
      req.merchantAuth!.userId,
      id,
      req.ip,
    );
  }

  @Get('deliveries')
  @RequirePermissions(PERMISSIONS.WEBHOOKS_READ)
  async deliveries(@Req() req: RequestWithAuth) {
    const deliveries = await this.webhooks.listDeliveries(req.merchantAuth!.organizationId);
    return { deliveries };
  }

  @Post('deliveries/:id/replay')
  @RequirePermissions(PERMISSIONS.WEBHOOKS_MANAGE)
  async replay(@Req() req: RequestWithAuth, @Param('id') id: string) {
    return this.webhooks.replayDelivery(
      req.merchantAuth!.organizationId,
      req.merchantAuth!.userId,
      id,
      req.ip,
    );
  }
}

@Global()
@Module({
  controllers: [WebhooksController],
  providers: [WebhooksService],
  exports: [WebhooksService],
})
export class WebhooksModule {}
