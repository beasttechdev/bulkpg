import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Global,
  Injectable,
  Module,
  NotFoundException,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Environment } from '@payorch/db';
import { formatPaiseToDecimal, LEGACY_MESSAGES, PERMISSIONS } from '@payorch/contracts';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.module';
import {
  MerchantAuthGuard,
  PermissionsGuard,
  RequirePermissions,
  type RequestWithAuth,
} from '../rbac/rbac.module';

export type OrderEntitlementCheckResult =
  | { allowed: true; periodKey: string; monthlyOrderLimit: number }
  | { allowed: false; httpStatus: number; message: string };

const changePlanSchema = z.object({
  planCode: z.string().min(2).max(64),
});

@Injectable()
export class EntitlementService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  currentPeriodKey(now = new Date()): string {
    const y = now.getUTCFullYear();
    const m = String(now.getUTCMonth() + 1).padStart(2, '0');
    return `${y}-${m}`;
  }

  async getRateLimitPerMinute(organizationId: string): Promise<number> {
    const sub = await this.prisma.subscription.findFirst({
      where: { organizationId },
      include: { plan: { select: { rateLimitPerMinute: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return sub?.plan.rateLimitPerMinute ?? 60;
  }

  async assertCanCreateOrder(
    organizationId: string,
    environment: Environment,
  ): Promise<OrderEntitlementCheckResult> {
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
    });
    if (!org || org.status !== 'ACTIVE') {
      return {
        allowed: false,
        httpStatus: 403,
        message: 'Merchant account is suspended or inactive',
      };
    }

    const sub = await this.prisma.subscription.findFirst({
      where: { organizationId },
      include: { plan: true },
      orderBy: { createdAt: 'desc' },
    });

    if (!sub) {
      return {
        allowed: false,
        httpStatus: 403,
        message: LEGACY_MESSAGES.PLAN_EXPIRED,
      };
    }

    const now = new Date();
    const effectiveExpired =
      sub.status === 'EXPIRED' ||
      ((sub.status === 'ACTIVE' || sub.status === 'TRIAL') &&
        sub.currentPeriodEnd.getTime() < now.getTime()) ||
      (sub.status === 'GRACE' &&
        sub.graceEndsAt !== null &&
        sub.graceEndsAt.getTime() < now.getTime());

    if (effectiveExpired) {
      return {
        allowed: false,
        httpStatus: 403,
        message: LEGACY_MESSAGES.PLAN_EXPIRED,
      };
    }

    if (sub.status === 'SUSPENDED' || sub.status === 'CANCELED') {
      return {
        allowed: false,
        httpStatus: 403,
        message: 'Subscription is not active',
      };
    }

    if (environment === 'LIVE') {
      if (!sub.plan.liveAccessEnabled) {
        return {
          allowed: false,
          httpStatus: 403,
          message: 'Current plan does not include live environment access',
        };
      }
      if (!org.liveApproved) {
        return {
          allowed: false,
          httpStatus: 403,
          message: 'Live environment access requires operational approval',
        };
      }
    }

    const periodKey = this.currentPeriodKey(now);
    const usage = await this.prisma.usageCounter.findUnique({
      where: {
        organizationId_environment_periodKey: {
          organizationId,
          environment,
          periodKey,
        },
      },
    });

    if ((usage?.orderCount ?? 0) >= sub.plan.monthlyOrderLimit) {
      return {
        allowed: false,
        httpStatus: 429,
        message: 'Monthly order quota exceeded for current plan',
      };
    }

    return {
      allowed: true,
      periodKey,
      monthlyOrderLimit: sub.plan.monthlyOrderLimit,
    };
  }

  async incrementOrderUsage(
    organizationId: string,
    environment: Environment,
    periodKey = this.currentPeriodKey(),
  ): Promise<void> {
    await this.prisma.usageCounter.upsert({
      where: {
        organizationId_environment_periodKey: {
          organizationId,
          environment,
          periodKey,
        },
      },
      update: { orderCount: { increment: 1 } },
      create: {
        organizationId,
        environment,
        periodKey,
        orderCount: 1,
      },
    });
  }

  async changePlan(
    organizationId: string,
    actorUserId: string,
    body: unknown,
    ipAddress?: string,
  ) {
    const parsed = changePlanSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException('Valid planCode is required');
    }
    const plan = await this.prisma.plan.findUnique({
      where: { code: parsed.data.planCode },
    });
    if (!plan || !plan.isActive) {
      throw new NotFoundException('Requested subscription plan is not available');
    }

    const now = new Date();
    const periodEnd = new Date(now.getTime() + plan.intervalDays * 86_400_000);
    const existing = await this.prisma.subscription.findFirst({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
    });

    const subscription = existing
      ? await this.prisma.subscription.update({
          where: { id: existing.id },
          data: {
            planId: plan.id,
            status: 'ACTIVE',
            currentPeriodStart: now,
            currentPeriodEnd: periodEnd,
            graceEndsAt: null,
            canceledAt: null,
          },
        })
      : await this.prisma.subscription.create({
          data: {
            organizationId,
            planId: plan.id,
            status: 'ACTIVE',
            currentPeriodStart: now,
            currentPeriodEnd: periodEnd,
          },
        });

    const invoiceNumber = `INV-${now.getUTCFullYear()}-${Date.now().toString().slice(-6)}`;
    const invoice = await this.prisma.billingInvoice.create({
      data: {
        organizationId,
        subscriptionId: subscription.id,
        invoiceNumber,
        amountPaise: plan.pricePaise,
        currency: 'INR',
        status: plan.pricePaise === 0n ? 'PAID' : 'ISSUED',
        issuedAt: now,
        dueAt: new Date(now.getTime() + 7 * 86_400_000),
        paidAt: plan.pricePaise === 0n ? now : null,
      },
    });

    await this.audit.record({
      organizationId,
      actorUserId,
      actorScope: 'MERCHANT',
      action: 'billing.plan_changed',
      targetType: 'Subscription',
      targetId: subscription.id,
      metadata: { planCode: plan.code, invoiceNumber },
      ipAddress,
    });

    return {
      subscription: {
        id: subscription.id,
        status: subscription.status,
        planCode: plan.code,
        planName: plan.name,
        currentPeriodEnd: subscription.currentPeriodEnd,
      },
      invoice: {
        invoiceNumber: invoice.invoiceNumber,
        amountInr: formatPaiseToDecimal(invoice.amountPaise),
        status: invoice.status,
      },
    };
  }

  async getBillingOverview(organizationId: string) {
    const subscription = await this.prisma.subscription.findFirst({
      where: { organizationId },
      include: { plan: true },
      orderBy: { createdAt: 'desc' },
    });

    const periodKey = this.currentPeriodKey();
    const usages = await this.prisma.usageCounter.findMany({
      where: { organizationId, periodKey },
    });

    const invoices = await this.prisma.billingInvoice.findMany({
      where: { organizationId },
      orderBy: { issuedAt: 'desc' },
      take: 25,
    });

    const plans = await this.prisma.plan.findMany({
      where: { isActive: true },
      orderBy: { pricePaise: 'asc' },
    });

    return {
      subscription: subscription
        ? {
            id: subscription.id,
            status: subscription.status,
            currentPeriodStart: subscription.currentPeriodStart,
            currentPeriodEnd: subscription.currentPeriodEnd,
            graceEndsAt: subscription.graceEndsAt,
            plan: {
              id: subscription.plan.id,
              code: subscription.plan.code,
              name: subscription.plan.name,
              description: subscription.plan.description,
              priceInr: formatPaiseToDecimal(subscription.plan.pricePaise),
              monthlyOrderLimit: subscription.plan.monthlyOrderLimit,
              rateLimitPerMinute: subscription.plan.rateLimitPerMinute,
              liveAccessEnabled: subscription.plan.liveAccessEnabled,
              features: subscription.plan.featuresJson,
            },
          }
        : null,
      usage: {
        periodKey,
        sandboxOrders: usages.find((u) => u.environment === 'SANDBOX')?.orderCount ?? 0,
        liveOrders: usages.find((u) => u.environment === 'LIVE')?.orderCount ?? 0,
      },
      invoices: invoices.map((inv) => ({
        id: inv.id,
        invoiceNumber: inv.invoiceNumber,
        amountInr: formatPaiseToDecimal(inv.amountPaise),
        currency: inv.currency,
        status: inv.status,
        issuedAt: inv.issuedAt,
        dueAt: inv.dueAt,
        paidAt: inv.paidAt,
      })),
      availablePlans: plans.map((p) => ({
        id: p.id,
        code: p.code,
        name: p.name,
        description: p.description,
        priceInr: formatPaiseToDecimal(p.pricePaise),
        monthlyOrderLimit: p.monthlyOrderLimit,
        rateLimitPerMinute: p.rateLimitPerMinute,
        liveAccessEnabled: p.liveAccessEnabled,
      })),
    };
  }
}

@Controller('api/v1/billing')
@UseGuards(MerchantAuthGuard, PermissionsGuard)
export class BillingController {
  constructor(private readonly entitlements: EntitlementService) {}

  @Get('overview')
  @RequirePermissions(PERMISSIONS.BILLING_READ)
  async getOverview(@Req() req: RequestWithAuth) {
    return this.entitlements.getBillingOverview(req.merchantAuth!.organizationId);
  }

  @Post('change-plan')
  @RequirePermissions(PERMISSIONS.BILLING_MANAGE)
  async changePlan(@Req() req: RequestWithAuth, @Body() body: unknown) {
    return this.entitlements.changePlan(
      req.merchantAuth!.organizationId,
      req.merchantAuth!.userId,
      body,
      req.ip,
    );
  }
}

@Global()
@Module({
  controllers: [BillingController],
  providers: [EntitlementService],
  exports: [EntitlementService],
})
export class PlansModule {}
