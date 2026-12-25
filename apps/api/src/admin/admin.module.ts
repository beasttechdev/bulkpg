import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Module,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type {
  Environment,
  OrderInternalStatus,
  OrgStatus,
  Prisma,
  SubscriptionStatus,
  UserStatus,
} from '@payorch/db';
import { formatIstTimestamp, formatPaiseToDecimal, formatPaiseToFixed } from '@payorch/contracts';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.module';
import { QueueService } from '../queue/queue.module';
import { WebhooksService } from '../webhooks/webhooks.module';
import { PlatformAdminGuard, type RequestWithAuth } from '../rbac/rbac.module';

const updateTenantSchema = z.object({
  status: z.enum(['ACTIVE', 'SUSPENDED']).optional(),
  liveApproved: z.boolean().optional(),
  subscriptionStatus: z
    .enum(['TRIAL', 'ACTIVE', 'GRACE', 'EXPIRED', 'SUSPENDED', 'CANCELED'])
    .optional(),
  planCode: z.string().min(2).max(64).optional(),
});

const updateUserSchema = z.object({
  status: z.enum(['ACTIVE', 'SUSPENDED']).optional(),
});

const createPlanSchema = z.object({
  code: z.string().regex(/^[a-z0-9-]+$/).min(2).max(64),
  name: z.string().min(2).max(120),
  description: z.string().max(500).optional().default(''),
  pricePaise: z.coerce.bigint().min(0n),
  intervalDays: z.number().int().min(1).max(365).default(30),
  monthlyOrderLimit: z.number().int().min(1).max(10_000_000).default(1000),
  rateLimitPerMinute: z.number().int().min(1).max(10_000).default(60),
  liveAccessEnabled: z.boolean().default(false),
});

const updatePlanSchema = z.object({
  name: z.string().min(2).max(120).optional(),
  monthlyOrderLimit: z.number().int().min(1).max(10_000_000).optional(),
  rateLimitPerMinute: z.number().int().min(1).max(10_000).optional(),
  liveAccessEnabled: z.boolean().optional(),
  isActive: z.boolean().optional(),
});

const updateProviderSchema = z.object({
  isGloballyEnabled: z.boolean().optional(),
  operationalStatus: z
    .enum(['AVAILABLE', 'BLOCKED_PREREQUISITES', 'DEGRADED', 'DISABLED'])
    .optional(),
  prerequisites: z.array(z.string().min(2).max(240)).max(20).optional(),
});

@Controller('api/v1/admin')
@UseGuards(PlatformAdminGuard)
export class AdminController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly queue: QueueService,
    private readonly webhooks: WebhooksService,
  ) {}

  @Get('status')
  async systemStatus() {
    const [orgCount, userCount, orderCount, openReconCount, failedWebhooks, heartbeats, queueHealth] =
      await Promise.all([
        this.prisma.organization.count({ where: { deletedAt: null } }),
        this.prisma.user.count(),
        this.prisma.paymentOrder.count(),
        this.prisma.reconciliationIssue.count({
          where: { status: { in: ['OPEN', 'INVESTIGATING'] } },
        }),
        this.prisma.webhookDeliveryAttempt.count({ where: { status: 'FAILED' } }),
        this.prisma.serviceHeartbeat.findMany({ orderBy: { serviceName: 'asc' } }),
        this.queue.isHealthy(),
      ]);

    return {
      services: {
        database: { healthy: true },
        queue: queueHealth,
        heartbeats,
      },
      metrics: {
        organizations: orgCount,
        users: userCount,
        totalOrders: orderCount,
        openReconciliationIssues: openReconCount,
        failedWebhooks,
      },
    };
  }

  @Get('users')
  async listUsers() {
    const users = await this.prisma.user.findMany({
      include: {
        memberships: {
          include: { organization: { select: { name: true, slug: true } } },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });

    // Strictly zero passwordHash or mfaSecretEnc exposure
    return {
      users: users.map((u) => ({
        id: u.id,
        email: u.email,
        fullName: u.fullName,
        status: u.status,
        emailVerified: Boolean(u.emailVerifiedAt),
        mfaEnabled: u.mfaEnabled,
        isPlatformSuperAdmin: u.isPlatformSuperAdmin,
        memberships: u.memberships.map((m) => ({
          organizationName: m.organization.name,
          organizationSlug: m.organization.slug,
          role: m.role,
        })),
        createdAt: u.createdAt,
      })),
    };
  }

  @Patch('users/:id')
  async updateUser(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = updateUserSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid user update');
    if (id === req.adminAuth!.userId && parsed.data.status === 'SUSPENDED') {
      throw new BadRequestException('Cannot suspend your own super-admin account');
    }
    const existing = await this.prisma.user.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('User not found');

    const updated = await this.prisma.user.update({
      where: { id },
      data: {
        ...(parsed.data.status ? { status: parsed.data.status as UserStatus } : {}),
      },
    });

    if (parsed.data.status === 'SUSPENDED') {
      await this.prisma.authSession.updateMany({
        where: { userId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }

    await this.audit.record({
      actorUserId: req.adminAuth!.userId,
      actorScope: 'PLATFORM_ADMIN',
      action: 'admin.user_updated',
      targetType: 'User',
      targetId: id,
      metadata: { status: updated.status },
      ipAddress: req.ip,
    });

    return {
      user: {
        id: updated.id,
        email: updated.email,
        status: updated.status,
      },
    };
  }

  @Get('transactions')
  async monitorTransactions(
    @Query('environment') environment?: string,
    @Query('status') status?: string,
    @Query('provider') provider?: string,
    @Query('search') search?: string,
  ) {
    const where: Prisma.PaymentOrderWhereInput = {};
    if (environment === 'SANDBOX' || environment === 'LIVE') {
      where.environment = environment as Environment;
    }
    if (
      status &&
      [
        'CREATED',
        'CHECKOUT_READY',
        'PENDING',
        'VERIFIED_SUCCESS',
        'VERIFIED_FAILURE',
        'EXPIRED',
        'CANCELED',
        'REVIEW_REQUIRED',
      ].includes(status)
    ) {
      where.internalStatus = status as OrderInternalStatus;
    }
    if (provider && provider.trim()) {
      where.routingDecision = { providerCode: provider.trim() };
    }
    if (search && search.trim()) {
      where.merchantOrderId = { contains: search.trim(), mode: 'insensitive' };
    }

    const orders = await this.prisma.paymentOrder.findMany({
      where,
      include: {
        organization: { select: { name: true, slug: true } },
        routingDecision: { select: { providerCode: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 150,
    });

    // Strictly read-only monitoring with masked customer mobile
    return {
      transactions: orders.map((o) => ({
        id: o.id,
        organizationName: o.organization.name,
        organizationSlug: o.organization.slug,
        merchantOrderId: o.merchantOrderId,
        environment: o.environment,
        providerCode: o.routingDecision?.providerCode ?? 'unknown',
        amountInr: formatPaiseToFixed(o.amountPaise),
        customerMobileMasked: o.customerMobileMasked,
        internalStatus: o.internalStatus,
        externalTxnStatus: o.externalTxnStatus,
        verifiedUtr: o.verifiedUtr,
        createdAtIst: formatIstTimestamp(o.createdAt),
      })),
    };
  }

  @Get('webhooks/failed')
  async listFailedWebhooks() {
    const attempts = await this.prisma.webhookDeliveryAttempt.findMany({
      where: {
        OR: [{ status: 'FAILED' }, { deadLetteredAt: { not: null } }],
      },
      include: {
        organization: { select: { name: true, slug: true } },
        webhookEndpoint: { select: { url: true, environment: true, circuitState: true } },
        paymentOrder: { select: { merchantOrderId: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 150,
    });

    return {
      failedWebhooks: attempts.map((a) => ({
        id: a.id,
        organizationId: a.organizationId,
        organizationName: a.organization.name,
        eventId: a.eventId,
        orderId: a.paymentOrder.merchantOrderId,
        url: a.webhookEndpoint.url,
        environment: a.webhookEndpoint.environment,
        circuitState: a.webhookEndpoint.circuitState,
        status: a.status,
        responseStatus: a.responseStatus,
        errorCategory: a.errorCategory,
        latencyMs: a.latencyMs,
        attemptNumber: a.attemptNumber,
        deadLetteredAt: a.deadLetteredAt,
        nextRetryAt: a.nextRetryAt,
        createdAt: a.createdAt,
      })),
    };
  }

  @Post('webhooks/:id/replay')
  async adminReplayWebhook(@Req() req: RequestWithAuth, @Param('id') id: string) {
    const attempt = await this.prisma.webhookDeliveryAttempt.findUnique({ where: { id } });
    if (!attempt) throw new NotFoundException('Webhook delivery attempt not found');

    const result = await this.webhooks.replayDelivery(
      attempt.organizationId,
      req.adminAuth!.userId,
      attempt.id,
      req.ip,
    );

    await this.audit.record({
      organizationId: attempt.organizationId,
      actorUserId: req.adminAuth!.userId,
      actorScope: 'PLATFORM_ADMIN',
      action: 'admin.webhook_replayed',
      targetType: 'WebhookDeliveryAttempt',
      targetId: attempt.id,
      metadata: { delivered: result.delivered, statusCode: result.statusCode },
      ipAddress: req.ip,
    });

    return result;
  }

  @Get('tenants')
  async listTenants() {
    const orgs = await this.prisma.organization.findMany({
      where: { deletedAt: null },
      include: {
        subscriptions: {
          include: { plan: true },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
        _count: {
          select: { memberships: true, paymentOrders: true, apiKeys: true, providerConnections: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return {
      tenants: orgs.map((o) => ({
        id: o.id,
        name: o.name,
        slug: o.slug,
        status: o.status,
        liveApproved: o.liveApproved,
        subscriptionStatus: o.subscriptions[0]?.status ?? 'NONE',
        planCode: o.subscriptions[0]?.plan.code ?? null,
        planName: o.subscriptions[0]?.plan.name ?? null,
        memberCount: o._count.memberships,
        orderCount: o._count.paymentOrders,
        apiKeyCount: o._count.apiKeys,
        providerConnectionCount: o._count.providerConnections,
        createdAt: o.createdAt,
      })),
    };
  }

  @Patch('tenants/:id')
  async updateTenant(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = updateTenantSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Invalid tenant update');
    }
    const org = await this.prisma.organization.findUnique({ where: { id } });
    if (!org) throw new NotFoundException('Tenant not found');

    if (parsed.data.status !== undefined || parsed.data.liveApproved !== undefined) {
      await this.prisma.organization.update({
        where: { id },
        data: {
          ...(parsed.data.status ? { status: parsed.data.status as OrgStatus } : {}),
          ...(parsed.data.liveApproved !== undefined
            ? { liveApproved: parsed.data.liveApproved }
            : {}),
        },
      });
    }

    if (parsed.data.subscriptionStatus || parsed.data.planCode) {
      const latestSub = await this.prisma.subscription.findFirst({
        where: { organizationId: id },
        orderBy: { createdAt: 'desc' },
      });
      const plan = parsed.data.planCode
        ? await this.prisma.plan.findUnique({ where: { code: parsed.data.planCode } })
        : null;

      if (latestSub) {
        const now = new Date();
        await this.prisma.subscription.update({
          where: { id: latestSub.id },
          data: {
            ...(parsed.data.subscriptionStatus
              ? { status: parsed.data.subscriptionStatus as SubscriptionStatus }
              : {}),
            ...(plan ? { planId: plan.id } : {}),
            ...(parsed.data.subscriptionStatus === 'ACTIVE'
              ? { currentPeriodEnd: new Date(now.getTime() + 30 * 86_400_000) }
              : {}),
          },
        });
      }
    }

    await this.audit.record({
      organizationId: id,
      actorUserId: req.adminAuth!.userId,
      actorScope: 'PLATFORM_ADMIN',
      action: 'admin.tenant_updated',
      targetType: 'Organization',
      targetId: id,
      metadata: parsed.data,
      ipAddress: req.ip,
    });

    return { updated: true };
  }

  @Get('plans')
  async listPlans() {
    const plans = await this.prisma.plan.findMany({ orderBy: { pricePaise: 'asc' } });
    return {
      plans: plans.map((p) => ({
        id: p.id,
        code: p.code,
        name: p.name,
        description: p.description,
        priceInr: formatPaiseToDecimal(p.pricePaise),
        intervalDays: p.intervalDays,
        monthlyOrderLimit: p.monthlyOrderLimit,
        rateLimitPerMinute: p.rateLimitPerMinute,
        liveAccessEnabled: p.liveAccessEnabled,
        isActive: p.isActive,
      })),
    };
  }

  @Post('plans')
  async createPlan(@Req() req: RequestWithAuth, @Body() body: unknown) {
    const parsed = createPlanSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Invalid plan');
    }
    const plan = await this.prisma.plan.create({ data: parsed.data });
    await this.audit.record({
      actorUserId: req.adminAuth!.userId,
      actorScope: 'PLATFORM_ADMIN',
      action: 'admin.plan_created',
      targetType: 'Plan',
      targetId: plan.id,
      metadata: { code: plan.code },
      ipAddress: req.ip,
    });
    return { plan: { ...plan, pricePaise: plan.pricePaise.toString() } };
  }

  @Patch('plans/:id')
  async updatePlan(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = updatePlanSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid plan update');
    const existing = await this.prisma.plan.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Plan not found');

    const updated = await this.prisma.plan.update({
      where: { id },
      data: parsed.data,
    });

    await this.audit.record({
      actorUserId: req.adminAuth!.userId,
      actorScope: 'PLATFORM_ADMIN',
      action: 'admin.plan_updated',
      targetType: 'Plan',
      targetId: id,
      metadata: parsed.data,
      ipAddress: req.ip,
    });

    return { plan: { ...updated, pricePaise: updated.pricePaise.toString() } };
  }

  @Get('providers')
  async listProviders() {
    const [providers, connections] = await Promise.all([
      this.prisma.providerCatalog.findMany({ orderBy: { code: 'asc' } }),
      this.prisma.providerConnection.findMany({
        where: { deletedAt: null },
        include: { organization: { select: { name: true, slug: true } } },
        orderBy: { updatedAt: 'desc' },
        take: 100,
      }),
    ]);

    return {
      providers,
      maskedConnections: connections.map((c) => ({
        id: c.id,
        organizationName: c.organization.name,
        environment: c.environment,
        providerCode: c.providerCode,
        merchantEntityRef: c.merchantEntityRef,
        status: c.status,
        healthStatus: c.healthStatus,
        verifiedIdentityMasked: c.verifiedIdentityMasked,
        lastVerifiedAt: c.lastVerifiedAt,
        lastCheckedAt: c.lastCheckedAt,
      })),
    };
  }

  @Patch('providers/:code')
  async updateProvider(
    @Req() req: RequestWithAuth,
    @Param('code') code: string,
    @Body() body: unknown,
  ) {
    const parsed = updateProviderSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException('Invalid provider catalog update');
    }
    const existing = await this.prisma.providerCatalog.findUnique({ where: { code } });
    if (!existing) throw new NotFoundException('Provider not found');

    const updated = await this.prisma.providerCatalog.update({
      where: { code },
      data: {
        ...(parsed.data.isGloballyEnabled !== undefined
          ? { isGloballyEnabled: parsed.data.isGloballyEnabled }
          : {}),
        ...(parsed.data.operationalStatus
          ? { operationalStatus: parsed.data.operationalStatus }
          : {}),
        ...(parsed.data.prerequisites
          ? { prerequisitesJson: parsed.data.prerequisites as Prisma.InputJsonValue }
          : {}),
      },
    });
    await this.audit.record({
      actorUserId: req.adminAuth!.userId,
      actorScope: 'PLATFORM_ADMIN',
      action: 'admin.provider_updated',
      targetType: 'ProviderCatalog',
      targetId: updated.id,
      metadata: {
        code,
        isGloballyEnabled: updated.isGloballyEnabled,
        operationalStatus: updated.operationalStatus,
      },
      ipAddress: req.ip,
    });
    return { provider: updated };
  }

  @Get('audit-logs')
  async globalAuditLogs() {
    const events = await this.prisma.auditEvent.findMany({
      include: {
        actorUser: { select: { email: true } },
        organization: { select: { slug: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 150,
    });
    return {
      auditEvents: events.map((e) => ({
        id: e.id,
        action: e.action,
        actorScope: e.actorScope,
        actorEmail: e.actorUser?.email ?? null,
        organizationName: e.organization?.name ?? null,
        targetType: e.targetType,
        targetId: e.targetId,
        metadata: e.metadataJson,
        createdAt: e.createdAt,
      })),
    };
  }
}

@Module({
  controllers: [AdminController],
})
export class AdminModule {}
