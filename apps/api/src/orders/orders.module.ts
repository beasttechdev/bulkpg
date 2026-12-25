import {
  BadRequestException,
  Controller,
  Get,
  Global,
  Header,
  HttpException,
  HttpStatus,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Environment, OrderInternalStatus, Prisma } from '@payorch/db';
import {
  formatIstTimestamp,
  formatPaiseToDecimal,
  formatPaiseToFixed,
  PERMISSIONS,
  ProviderAdapterError,
} from '@payorch/contracts';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.module';
import { ProviderRegistry, ProvidersService } from '../providers/providers.module';
import {
  MerchantAuthGuard,
  PermissionsGuard,
  RequirePermissions,
  type RequestWithAuth,
} from '../rbac/rbac.module';
import { OrderStateMachineService } from './order-state-machine.service';
import { PaymentVerificationService } from './payment-verification.service';

@Injectable()
export class OrdersService {
  private readonly manualRefreshCooldown = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly providers: ProvidersService,
    private readonly registry: ProviderRegistry,
    private readonly stateMachine: OrderStateMachineService,
    private readonly verification: PaymentVerificationService,
  ) {}

  async getDashboardSummary(organizationId: string, environment?: Environment) {
    const envFilter = environment ? { environment } : {};
    const whereBase = { organizationId, ...envFilter };

    const [orders, apiKeyCount, webhookCount, activeConnection, subscription, openReconCount] =
      await Promise.all([
        this.prisma.paymentOrder.findMany({
          where: whereBase,
          select: {
            amountPaise: true,
            internalStatus: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
          take: 2000,
        }),
        this.prisma.apiKey.count({
          where: { organizationId, revokedAt: null, ...envFilter },
        }),
        this.prisma.webhookEndpoint.count({
          where: { organizationId, isActive: true, deletedAt: null, ...envFilter },
        }),
        this.prisma.providerConnection.findFirst({
          where: { organizationId, status: 'ACTIVE', deletedAt: null, ...envFilter },
        }),
        this.prisma.subscription.findFirst({
          where: { organizationId },
          include: { plan: true },
          orderBy: { createdAt: 'desc' },
        }),
        this.prisma.reconciliationIssue.count({
          where: { organizationId, status: { in: ['OPEN', 'INVESTIGATING'] } },
        }),
      ]);

    let verifiedCount = 0;
    let verifiedVolumePaise = 0n;
    let pendingCount = 0;
    let pendingVolumePaise = 0n;
    let failedCount = 0;
    let failedVolumePaise = 0n;

    const trendMap = new Map<string, { date: string; verifiedCount: number; volumePaise: bigint }>();
    for (let i = 6; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86_400_000);
      const key = d.toISOString().slice(0, 10);
      trendMap.set(key, { date: key, verifiedCount: 0, volumePaise: 0n });
    }

    for (const o of orders) {
      if (o.internalStatus === 'VERIFIED_SUCCESS') {
        verifiedCount++;
        verifiedVolumePaise += o.amountPaise;
        const dayKey = o.createdAt.toISOString().slice(0, 10);
        const bucket = trendMap.get(dayKey);
        if (bucket) {
          bucket.verifiedCount++;
          bucket.volumePaise += o.amountPaise;
        }
      } else if (
        o.internalStatus === 'VERIFIED_FAILURE' ||
        o.internalStatus === 'EXPIRED' ||
        o.internalStatus === 'CANCELED'
      ) {
        failedCount++;
        failedVolumePaise += o.amountPaise;
      } else {
        pendingCount++;
        pendingVolumePaise += o.amountPaise;
      }
    }

    return {
      totals: {
        totalOrders: orders.length,
        verifiedCount,
        verifiedVolumeInr: formatPaiseToFixed(verifiedVolumePaise),
        pendingCount,
        pendingVolumeInr: formatPaiseToFixed(pendingVolumePaise),
        failedCount,
        failedVolumeInr: formatPaiseToFixed(failedVolumePaise),
        openReconciliationIssues: openReconCount,
      },
      trend: Array.from(trendMap.values()).map((t) => ({
        date: t.date,
        verifiedCount: t.verifiedCount,
        volumeInr: Number(formatPaiseToDecimal(t.volumePaise)),
      })),
      setupChecklist: {
        providerConnected: Boolean(activeConnection),
        apiKeyCreated: apiKeyCount > 0,
        webhookConfigured: webhookCount > 0,
        subscriptionStatus: subscription?.status ?? 'NONE',
        planName: subscription?.plan.name ?? 'None',
      },
    };
  }

  async listOrders(
    organizationId: string,
    query: {
      environment?: string;
      status?: string;
      provider?: string;
      branch?: string;
      search?: string;
      from?: string;
      to?: string;
      page?: string;
      pageSize?: string;
    },
  ) {
    const page = Math.max(1, Number(query.page ?? 1) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize ?? 20) || 20));
    const where = this.buildWhereClause(organizationId, query);

    const [total, items] = await Promise.all([
      this.prisma.paymentOrder.count({ where }),
      this.prisma.paymentOrder.findMany({
        where,
        include: {
          routingDecision: { select: { providerCode: true, selectedConnectionId: true } },
          attempts: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { providerCode: true, providerOrderRef: true },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);

    return {
      timezone: 'Asia/Kolkata (IST)',
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / pageSize)),
      },
      orders: items.map((o) => ({
        id: o.id,
        merchantOrderId: o.merchantOrderId,
        branchCode: o.branchCode,
        environment: o.environment,
        providerCode: o.routingDecision?.providerCode ?? o.attempts[0]?.providerCode ?? 'unknown',
        providerOrderRef: o.attempts[0]?.providerOrderRef ?? null,
        amountInr: formatPaiseToFixed(o.amountPaise),
        amountCompact: formatPaiseToDecimal(o.amountPaise),
        currency: o.currency,
        customerMobileMasked: o.customerMobileMasked,
        internalStatus: o.internalStatus,
        externalTxnStatus: o.externalTxnStatus,
        verifiedUtr: o.verifiedUtr,
        remark1: o.remark1,
        remark2: o.remark2,
        createdAt: o.createdAt,
        createdAtIst: formatIstTimestamp(o.createdAt),
        verifiedAt: o.verifiedAt,
      })),
    };
  }

  async getOrderDetail(organizationId: string, id: string) {
    const order = await this.prisma.paymentOrder.findFirst({
      where: { id, organizationId },
      include: {
        routingDecision: true,
        attempts: { orderBy: { createdAt: 'asc' } },
        transitions: { orderBy: { createdAt: 'asc' } },
        events: { orderBy: { createdAt: 'asc' } },
        observations: { orderBy: { observedAt: 'desc' }, take: 20 },
        reconciliationIssues: {
          orderBy: { createdAt: 'desc' },
          include: { notes: { orderBy: { createdAt: 'asc' } } },
        },
        webhookDeliveries: {
          orderBy: { createdAt: 'desc' },
          include: { webhookEndpoint: { select: { url: true } } },
        },
      },
    });
    if (!order) {
      throw new NotFoundException('Payment order not found');
    }

    let refundsSupported = false;
    let settlementsSupported = false;
    const providerCode = order.routingDecision?.providerCode ?? order.attempts[0]?.providerCode;
    if (providerCode) {
      try {
        const adapter = this.registry.getAdapter(providerCode);
        refundsSupported = adapter.capabilities.supportsRefunds;
        settlementsSupported = adapter.capabilities.supportsSettlements;
      } catch {
        // leave false
      }
    }

    return {
      order: {
        id: order.id,
        merchantOrderId: order.merchantOrderId,
        branchCode: order.branchCode,
        environment: order.environment,
        amountInr: formatPaiseToFixed(order.amountPaise),
        currency: order.currency,
        customerMobileMasked: order.customerMobileMasked,
        redirectUrl: order.redirectUrl,
        remark1: order.remark1,
        remark2: order.remark2,
        internalStatus: order.internalStatus,
        externalTxnStatus: order.externalTxnStatus,
        verifiedUtr: order.verifiedUtr,
        verifiedAt: order.verifiedAt,
        checkoutExpiresAt: order.checkoutExpiresAt,
        createdAt: order.createdAt,
        createdAtIst: formatIstTimestamp(order.createdAt),
        refundsSupported,
        settlementsSupported,
      },
      routingDecision: order.routingDecision
        ? {
            id: order.routingDecision.id,
            providerCode: order.routingDecision.providerCode,
            selectedConnectionId: order.routingDecision.selectedConnectionId,
            connectionVersion: order.routingDecision.connectionVersion,
            reason: order.routingDecision.reason,
            createdAt: order.routingDecision.createdAt,
          }
        : null,
      attempts: order.attempts.map((a) => ({
        id: a.id,
        providerCode: a.providerCode,
        providerOrderRef: a.providerOrderRef,
        connectionVersion: a.connectionVersion,
        status: a.status,
        createdAt: a.createdAt,
      })),
      observations: order.observations.map((obs) => ({
        id: obs.id,
        providerCode: obs.providerCode,
        observedStatus: obs.observedStatus,
        observedUtr: obs.observedUtr,
        observedAt: obs.observedAt,
      })),
      timeline: order.transitions.map((t) => ({
        id: t.id,
        fromStatus: t.fromStatus,
        toStatus: t.toStatus,
        reason: t.reason,
        actorType: t.actorType,
        createdAt: t.createdAt,
      })),
      events: order.events.map((e) => ({
        id: e.id,
        eventType: e.eventType,
        source: e.source,
        verified: e.verified,
        normalizedStatus: e.normalizedStatus,
        utr: e.utr,
        createdAt: e.createdAt,
      })),
      reconciliationIssues: order.reconciliationIssues,
      webhookDeliveries: order.webhookDeliveries.map((w) => ({
        id: w.id,
        eventId: w.eventId,
        url: w.webhookEndpoint.url,
        status: w.status,
        responseStatus: w.responseStatus,
        latencyMs: w.latencyMs,
        errorCategory: w.errorCategory,
        attemptNumber: w.attemptNumber,
        deadLetteredAt: w.deadLetteredAt,
        isTestEvent: w.isTestEvent,
        createdAt: w.createdAt,
      })),
    };
  }

  /**
   * Throttled merchant-initiated authoritative status refresh.
   * NEVER manually sets SUCCESS or fabricates a UTR.
   */
  async refreshOrderStatus(
    organizationId: string,
    actorUserId: string,
    orderId: string,
    ipAddress?: string,
  ) {
    const order = await this.prisma.paymentOrder.findFirst({
      where: { id: orderId, organizationId },
      include: {
        attempts: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          include: { providerConnection: true },
        },
      },
    });
    if (!order) throw new NotFoundException('Payment order not found');

    const lastRefresh = this.manualRefreshCooldown.get(order.id) ?? 0;
    if (Date.now() - lastRefresh < 10_000) {
      throw new HttpException(
        'Status refresh is throttled. Please wait before refreshing again.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    this.manualRefreshCooldown.set(order.id, Date.now());

    const attempt = order.attempts[0];
    if (!attempt) {
      return {
        refreshed: false,
        status: order.internalStatus,
        message: 'No provider attempt exists for this order',
      };
    }

    const conn = attempt.providerConnection;
    if (conn.credentialsRevokedAt || conn.status === 'DISCONNECTED') {
      await this.prisma.reconciliationIssue.create({
        data: {
          organizationId,
          paymentOrderId: order.id,
          issueType: 'DISCONNECTED_PROVIDER',
          category: 'DISCONNECTED_PROVIDER',
          severity: 'MEDIUM',
          detailsJson: {
            providerCode: conn.providerCode,
            connectionId: conn.id,
            note: 'Status refresh blocked because provider connection is disconnected or credentials were revoked.',
          },
        },
      });
      return {
        refreshed: false,
        blocked: true,
        status: order.internalStatus,
        message:
          'Verification blocked: provider connection is disconnected or credentials were revoked. Reconnect to verify.',
      };
    }

    const adapter = this.registry.getAdapter(attempt.providerCode);
    try {
      const ctx = await this.providers.buildConnectionContext(conn, 'manual_status_refresh');
      const obs = await adapter.checkStatus(ctx, attempt.providerOrderRef);

      await this.prisma.transactionObservation.create({
        data: {
          organizationId,
          paymentOrderId: order.id,
          providerCode: attempt.providerCode,
          observedStatus: obs.providerStatusCode,
          observedAmount: obs.amountPaise ?? null,
          observedCurrency: obs.currency ?? null,
          observedUtr: obs.utr ?? null,
          rawMetaJson: { source: 'merchant_refresh' } as Prisma.InputJsonValue,
        },
      });

      await this.prisma.paymentOrder.update({
        where: { id: order.id },
        data: { lastPolledAt: new Date(), pollCount: { increment: 1 } },
      });

      if (obs.outcome === 'VERIFIED_SUCCESS' || obs.outcome === 'VERIFIED_FAILURE' || obs.outcome === 'EXPIRED') {
        const decision = await this.stateMachine.applyTransition({
          organizationId,
          paymentOrderId: order.id,
          providerAttemptId: attempt.id,
          targetStatus: obs.outcome,
          reason: 'Authoritative provider status check',
          actorType: 'STATUS_POLL',
          actorId: actorUserId,
          expectedAmountPaise: obs.amountPaise,
          expectedCurrency: obs.currency,
          expectedProviderAccountRef: conn.providerAccountRef,
          receivedProviderAccountRef: obs.providerAccountRef,
          verifiedUtr: obs.utr,
          rawEvidence: obs.rawEvidence,
        });
        await this.verification.announce(organizationId, order.id, decision);
      }

      await this.audit.record({
        organizationId,
        actorUserId,
        actorScope: 'MERCHANT',
        action: 'order.status_refreshed',
        targetType: 'PaymentOrder',
        targetId: order.id,
        metadata: { observedStatus: obs.providerStatusCode },
        ipAddress,
      });

      const refreshedOrder = await this.prisma.paymentOrder.findUniqueOrThrow({
        where: { id: order.id },
      });

      return {
        refreshed: true,
        internalStatus: refreshedOrder.internalStatus,
        externalTxnStatus: refreshedOrder.externalTxnStatus,
        observedStatus: obs.providerStatusCode,
      };
    } catch (err) {
      if (err instanceof ProviderAdapterError) {
        return {
          refreshed: false,
          blocked: err.category === 'BLOCKED',
          errorCategory: err.category,
          message: err.message,
        };
      }
      throw err;
    }
  }

  async requestRefund(organizationId: string, orderId: string) {
    const order = await this.prisma.paymentOrder.findFirst({
      where: { id: orderId, organizationId },
      include: { attempts: { orderBy: { createdAt: 'desc' }, take: 1 } },
    });
    if (!order) throw new NotFoundException('Payment order not found');

    const providerCode = order.attempts[0]?.providerCode;
    if (!providerCode) {
      throw new BadRequestException('Refunds are not available for orders without a provider attempt');
    }
    const adapter = this.registry.getAdapter(providerCode);
    if (!adapter.capabilities.supportsRefunds) {
      throw new HttpException(
        {
          message: `Refund capability is unsupported by provider "${adapter.displayName}"`,
          errorCategory: 'UNAVAILABLE',
          supported: false,
        },
        HttpStatus.NOT_IMPLEMENTED,
      );
    }
    throw new HttpException('Refund execution not provisioned', HttpStatus.NOT_IMPLEMENTED);
  }

  async exportOrdersCsv(
    organizationId: string,
    actorUserId: string,
    query: { environment?: string; status?: string; provider?: string; branch?: string; from?: string; to?: string },
    ipAddress?: string,
  ): Promise<string> {
    const where = this.buildWhereClause(organizationId, query);
    const items = await this.prisma.paymentOrder.findMany({
      where,
      include: {
        routingDecision: { select: { providerCode: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 5000,
    });

    await this.audit.record({
      organizationId,
      actorUserId,
      actorScope: 'MERCHANT',
      action: 'orders.exported_csv',
      targetType: 'PaymentOrder',
      metadata: { rowCount: items.length, filters: query },
      ipAddress,
    });

    const escapeCsv = (val: string) => {
      const safe = /^[=+\-@]/.test(val) ? `'${val}` : val;
      return `"${safe.replace(/"/g, '""')}"`;
    };

    const header = [
      'Order ID',
      'Environment',
      'Provider',
      'Branch',
      'Amount (INR)',
      'Currency',
      'Customer Mobile (Masked)',
      'Status',
      'Internal Status',
      'UTR',
      'Remark 1',
      'Remark 2',
      'Created (IST)',
    ].join(',');

    const rows = items.map((o) =>
      [
        o.merchantOrderId,
        o.environment,
        o.routingDecision?.providerCode ?? '',
        o.branchCode,
        formatPaiseToFixed(o.amountPaise),
        o.currency,
        o.customerMobileMasked,
        o.externalTxnStatus,
        o.internalStatus,
        o.verifiedUtr ?? '',
        o.remark1,
        o.remark2,
        formatIstTimestamp(o.createdAt),
      ]
        .map(escapeCsv)
        .join(','),
    );

    return [header, ...rows].join('\n');
  }

  async getReportsSummary(
    organizationId: string,
    query: { environment?: string; from?: string; to?: string },
  ) {
    const where = this.buildWhereClause(organizationId, query);
    const [orders, openRecon] = await Promise.all([
      this.prisma.paymentOrder.findMany({
        where,
        include: {
          routingDecision: { select: { providerCode: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 5000,
      }),
      this.prisma.reconciliationIssue.count({
        where: { organizationId, status: { in: ['OPEN', 'INVESTIGATING'] } },
      }),
    ]);

    const byProvider = new Map<
      string,
      { providerCode: string; totalCount: number; verifiedCount: number; verifiedVolumePaise: bigint; failedCount: number }
    >();
    const byStatus = new Map<string, { status: string; count: number; volumePaise: bigint }>();

    let verifiedVolumePaise = 0n;
    let verifiedCount = 0;

    for (const o of orders) {
      const pCode = o.routingDecision?.providerCode ?? 'unassigned';
      const pEntry = byProvider.get(pCode) ?? {
        providerCode: pCode,
        totalCount: 0,
        verifiedCount: 0,
        verifiedVolumePaise: 0n,
        failedCount: 0,
      };
      pEntry.totalCount++;
      if (o.internalStatus === 'VERIFIED_SUCCESS') {
        pEntry.verifiedCount++;
        pEntry.verifiedVolumePaise += o.amountPaise;
        verifiedCount++;
        verifiedVolumePaise += o.amountPaise;
      } else if (
        o.internalStatus === 'VERIFIED_FAILURE' ||
        o.internalStatus === 'EXPIRED' ||
        o.internalStatus === 'CANCELED'
      ) {
        pEntry.failedCount++;
      }
      byProvider.set(pCode, pEntry);

      const sEntry = byStatus.get(o.internalStatus) ?? {
        status: o.internalStatus,
        count: 0,
        volumePaise: 0n,
      };
      sEntry.count++;
      sEntry.volumePaise += o.amountPaise;
      byStatus.set(o.internalStatus, sEntry);
    }

    return {
      timezone: 'Asia/Kolkata (IST)',
      totalOrders: orders.length,
      verifiedCount,
      verifiedVolumeInr: formatPaiseToFixed(verifiedVolumePaise),
      successRatePct:
        orders.length > 0 ? Math.round((verifiedCount / orders.length) * 10000) / 100 : 0,
      openReconciliationIssues: openRecon,
      byProvider: Array.from(byProvider.values()).map((p) => ({
        providerCode: p.providerCode,
        totalCount: p.totalCount,
        verifiedCount: p.verifiedCount,
        failedCount: p.failedCount,
        verifiedVolumeInr: formatPaiseToFixed(p.verifiedVolumePaise),
      })),
      byStatus: Array.from(byStatus.values()).map((s) => ({
        status: s.status,
        count: s.count,
        volumeInr: formatPaiseToFixed(s.volumePaise),
      })),
    };
  }

  private buildWhereClause(
    organizationId: string,
    query: {
      environment?: string;
      status?: string;
      provider?: string;
      branch?: string;
      search?: string;
      from?: string;
      to?: string;
    },
  ): Prisma.PaymentOrderWhereInput {
    const where: Prisma.PaymentOrderWhereInput = { organizationId };

    if (query.environment === 'SANDBOX' || query.environment === 'LIVE') {
      where.environment = query.environment;
    }
    if (
      query.status &&
      [
        'CREATED',
        'CHECKOUT_READY',
        'PENDING',
        'VERIFIED_SUCCESS',
        'VERIFIED_FAILURE',
        'EXPIRED',
        'CANCELED',
        'REVIEW_REQUIRED',
      ].includes(query.status)
    ) {
      where.internalStatus = query.status as OrderInternalStatus;
    }
    if (query.provider && query.provider.trim().length > 0) {
      where.routingDecision = { providerCode: query.provider.trim() };
    }
    if (query.branch && query.branch.trim().length > 0) {
      where.branchCode = query.branch.trim();
    }
    if (query.search && query.search.trim().length > 0) {
      where.merchantOrderId = { contains: query.search.trim(), mode: 'insensitive' };
    }
    if (query.from || query.to) {
      where.createdAt = {};
      if (query.from) {
        const d = new Date(query.from);
        if (!Number.isNaN(d.getTime())) where.createdAt.gte = d;
      }
      if (query.to) {
        const d = new Date(query.to);
        if (!Number.isNaN(d.getTime())) where.createdAt.lte = d;
      }
    }
    return where;
  }
}

@Controller('api/v1')
@UseGuards(MerchantAuthGuard, PermissionsGuard)
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Get('dashboard/summary')
  @RequirePermissions(PERMISSIONS.DASHBOARD_READ)
  async summary(
    @Req() req: RequestWithAuth,
    @Query('environment') environment?: string,
  ) {
    const env =
      environment === 'SANDBOX' || environment === 'LIVE' ? environment : undefined;
    return this.orders.getDashboardSummary(req.merchantAuth!.organizationId, env);
  }

  @Get('reports/summary')
  @RequirePermissions(PERMISSIONS.ORDERS_READ)
  async reports(
    @Req() req: RequestWithAuth,
    @Query('environment') environment?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.orders.getReportsSummary(req.merchantAuth!.organizationId, {
      environment,
      from,
      to,
    });
  }

  @Get('orders')
  @RequirePermissions(PERMISSIONS.ORDERS_READ)
  async list(
    @Req() req: RequestWithAuth,
    @Query('environment') environment?: string,
    @Query('status') status?: string,
    @Query('provider') provider?: string,
    @Query('branch') branch?: string,
    @Query('search') search?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.orders.listOrders(req.merchantAuth!.organizationId, {
      environment,
      status,
      provider,
      branch,
      search,
      from,
      to,
      page,
      pageSize,
    });
  }

  @Get('orders/export.csv')
  @RequirePermissions(PERMISSIONS.ORDERS_EXPORT)
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="payments-export.csv"')
  async exportCsv(
    @Req() req: RequestWithAuth,
    @Query('environment') environment?: string,
    @Query('status') status?: string,
    @Query('provider') provider?: string,
    @Query('branch') branch?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.orders.exportOrdersCsv(
      req.merchantAuth!.organizationId,
      req.merchantAuth!.userId,
      { environment, status, provider, branch, from, to },
      req.ip,
    );
  }

  @Get('orders/:id')
  @RequirePermissions(PERMISSIONS.ORDERS_READ)
  async detail(@Req() req: RequestWithAuth, @Param('id') id: string) {
    return this.orders.getOrderDetail(req.merchantAuth!.organizationId, id);
  }

  @Post('orders/:id/refresh-status')
  @RequirePermissions(PERMISSIONS.ORDERS_READ)
  async refresh(@Req() req: RequestWithAuth, @Param('id') id: string) {
    return this.orders.refreshOrderStatus(
      req.merchantAuth!.organizationId,
      req.merchantAuth!.userId,
      id,
      req.ip,
    );
  }

  @Post('orders/:id/refund')
  @RequirePermissions(PERMISSIONS.ORDERS_EXPORT)
  async refund(@Req() req: RequestWithAuth, @Param('id') id: string) {
    return this.orders.requestRefund(req.merchantAuth!.organizationId, id);
  }
}

@Global()
@Module({
  controllers: [OrdersController],
  providers: [OrdersService, OrderStateMachineService, PaymentVerificationService],
  exports: [OrdersService, OrderStateMachineService, PaymentVerificationService],
})
export class OrdersModule {}
