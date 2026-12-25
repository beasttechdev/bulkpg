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
  Req,
  UseGuards,
} from '@nestjs/common';
import type { ReconciliationStatus } from '@payorch/db';
import { formatPaiseToFixed, PERMISSIONS } from '@payorch/contracts';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.module';
import { OrdersService } from '../orders/orders.module';
import {
  MerchantAuthGuard,
  PermissionsGuard,
  PlatformAdminGuard,
  RequirePermissions,
  type RequestWithAuth,
} from '../rbac/rbac.module';

const addNoteSchema = z.object({
  note: z.string().min(2).max(2000),
});

const adminUpdateIssueSchema = z.object({
  status: z.enum(['OPEN', 'INVESTIGATING', 'RESOLVED']).optional(),
  assignedToUserId: z.string().nullable().optional(),
});

@Controller('api/v1/reconciliation')
@UseGuards(MerchantAuthGuard, PermissionsGuard)
export class MerchantReconciliationController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly orders: OrdersService,
  ) {}

  @Get('issues')
  @RequirePermissions(PERMISSIONS.ORDERS_READ)
  async listIssues(@Req() req: RequestWithAuth) {
    const issues = await this.prisma.reconciliationIssue.findMany({
      where: { organizationId: req.merchantAuth!.organizationId },
      include: {
        paymentOrder: {
          select: {
            id: true,
            merchantOrderId: true,
            amountPaise: true,
            environment: true,
            internalStatus: true,
            externalTxnStatus: true,
          },
        },
        notes: { orderBy: { createdAt: 'asc' } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    return {
      issues: issues.map((i) => ({
        id: i.id,
        category: i.category,
        issueType: i.issueType,
        severity: i.severity,
        status: i.status,
        reverificationRequestedAt: i.reverificationRequestedAt,
        details: i.detailsJson,
        order: {
          id: i.paymentOrder.id,
          merchantOrderId: i.paymentOrder.merchantOrderId,
          amountInr: formatPaiseToFixed(i.paymentOrder.amountPaise),
          environment: i.paymentOrder.environment,
          internalStatus: i.paymentOrder.internalStatus,
          externalTxnStatus: i.paymentOrder.externalTxnStatus,
        },
        notes: i.notes,
        createdAt: i.createdAt,
        resolvedAt: i.resolvedAt,
      })),
    };
  }

  @Post('issues/:id/notes')
  @RequirePermissions(PERMISSIONS.ORDERS_READ)
  async addNote(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = addNoteSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Invalid note');
    }
    const issue = await this.prisma.reconciliationIssue.findFirst({
      where: { id, organizationId: req.merchantAuth!.organizationId },
    });
    if (!issue) throw new NotFoundException('Reconciliation issue not found');

    const note = await this.prisma.reconciliationNote.create({
      data: {
        organizationId: issue.organizationId,
        issueId: issue.id,
        authorUserId: req.merchantAuth!.userId,
        authorScope: 'MERCHANT',
        note: parsed.data.note.trim(),
      },
    });

    await this.audit.record({
      organizationId: issue.organizationId,
      actorUserId: req.merchantAuth!.userId,
      actorScope: 'MERCHANT',
      action: 'reconciliation.note_added',
      targetType: 'ReconciliationIssue',
      targetId: issue.id,
      ipAddress: req.ip,
    });

    return { note };
  }

  @Post('issues/:id/reverify')
  @RequirePermissions(PERMISSIONS.ORDERS_READ)
  async requestReverification(@Req() req: RequestWithAuth, @Param('id') id: string) {
    const issue = await this.prisma.reconciliationIssue.findFirst({
      where: { id, organizationId: req.merchantAuth!.organizationId },
    });
    if (!issue) throw new NotFoundException('Reconciliation issue not found');

    await this.prisma.reconciliationIssue.update({
      where: { id: issue.id },
      data: {
        status: issue.status === 'OPEN' ? 'INVESTIGATING' : issue.status,
        reverificationRequestedAt: new Date(),
      },
    });

    const refreshResult = await this.orders.refreshOrderStatus(
      req.merchantAuth!.organizationId,
      req.merchantAuth!.userId,
      issue.paymentOrderId,
      req.ip,
    );

    return { reverificationRequested: true, refreshResult };
  }
}

@Controller('api/v1/admin/reconciliation')
@UseGuards(PlatformAdminGuard)
export class AdminReconciliationController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Get('issues')
  async listAll() {
    const issues = await this.prisma.reconciliationIssue.findMany({
      include: {
        organization: { select: { name: true, slug: true } },
        paymentOrder: {
          select: {
            merchantOrderId: true,
            amountPaise: true,
            environment: true,
            internalStatus: true,
          },
        },
        notes: { orderBy: { createdAt: 'asc' } },
      },
      orderBy: { createdAt: 'desc' },
      take: 150,
    });

    return {
      issues: issues.map((i) => ({
        id: i.id,
        organizationName: i.organization.name,
        category: i.category,
        severity: i.severity,
        status: i.status,
        assignedToUserId: i.assignedToUserId,
        orderId: i.paymentOrder.merchantOrderId,
        amountInr: formatPaiseToFixed(i.paymentOrder.amountPaise),
        environment: i.paymentOrder.environment,
        internalStatus: i.paymentOrder.internalStatus,
        details: i.detailsJson,
        notes: i.notes,
        createdAt: i.createdAt,
      })),
    };
  }

  /**
   * Support/Super-Admin may assign and annotate cases, NEVER edit financial evidence or mark orders paid.
   */
  @Patch('issues/:id')
  async updateCase(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = adminUpdateIssueSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException('Invalid reconciliation update');
    }
    const existing = await this.prisma.reconciliationIssue.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Reconciliation issue not found');

    const updated = await this.prisma.reconciliationIssue.update({
      where: { id },
      data: {
        ...(parsed.data.status
          ? {
              status: parsed.data.status as ReconciliationStatus,
              resolvedAt: parsed.data.status === 'RESOLVED' ? new Date() : null,
            }
          : {}),
        ...(parsed.data.assignedToUserId !== undefined
          ? { assignedToUserId: parsed.data.assignedToUserId }
          : {}),
      },
    });

    await this.audit.record({
      organizationId: existing.organizationId,
      actorUserId: req.adminAuth!.userId,
      actorScope: 'PLATFORM_ADMIN',
      action: 'admin.reconciliation_updated',
      targetType: 'ReconciliationIssue',
      targetId: id,
      metadata: parsed.data,
      ipAddress: req.ip,
    });

    return { issue: updated };
  }

  @Post('issues/:id/notes')
  async addAdminNote(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = addNoteSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Valid note is required');
    const existing = await this.prisma.reconciliationIssue.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Reconciliation issue not found');

    const note = await this.prisma.reconciliationNote.create({
      data: {
        organizationId: existing.organizationId,
        issueId: existing.id,
        authorUserId: req.adminAuth!.userId,
        authorScope: 'PLATFORM_ADMIN',
        note: parsed.data.note.trim(),
      },
    });

    await this.audit.record({
      organizationId: existing.organizationId,
      actorUserId: req.adminAuth!.userId,
      actorScope: 'PLATFORM_ADMIN',
      action: 'admin.reconciliation_note_added',
      targetType: 'ReconciliationIssue',
      targetId: existing.id,
      ipAddress: req.ip,
    });

    return { note };
  }
}

@Module({
  controllers: [MerchantReconciliationController, AdminReconciliationController],
})
export class ReconciliationModule {}
