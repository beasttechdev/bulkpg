import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Module,
  NotFoundException,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { OrgRole } from '@payorch/db';
import { ORG_ROLES, PERMISSIONS } from '@payorch/contracts';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.module';
import {
  MerchantAuthGuard,
  PermissionsGuard,
  RequirePermissions,
  type RequestWithAuth,
} from '../rbac/rbac.module';
import { generateOpaqueToken, sha256Hex } from '../common/crypto';

const updateOrgSchema = z.object({
  name: z.string().min(2).max(120).optional(),
  brandName: z.string().min(2).max(120).optional(),
  allowedRedirectDomains: z.array(z.string().min(3).max(200)).max(20).optional(),
});

const inviteMemberSchema = z.object({
  email: z.string().email(),
  role: z.enum(ORG_ROLES),
});

const updateRoleSchema = z.object({
  role: z.enum(ORG_ROLES),
});

@Controller('api/v1/organization')
@UseGuards(MerchantAuthGuard, PermissionsGuard)
export class OrganizationsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Get('settings')
  @RequirePermissions(PERMISSIONS.SETTINGS_READ)
  async getSettings(@Req() req: RequestWithAuth) {
    const org = await this.prisma.organization.findUniqueOrThrow({
      where: { id: req.merchantAuth!.organizationId },
    });
    return {
      organization: {
        id: org.id,
        name: org.name,
        slug: org.slug,
        brandName: org.brandName,
        allowedRedirectDomains: org.allowedRedirectDomains,
        liveApproved: org.liveApproved,
        status: org.status,
        createdAt: org.createdAt,
      },
    };
  }

  @Patch('settings')
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
  async updateSettings(@Req() req: RequestWithAuth, @Body() body: unknown) {
    const parsed = updateOrgSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Invalid settings');
    }
    const updated = await this.prisma.organization.update({
      where: { id: req.merchantAuth!.organizationId },
      data: {
        ...(parsed.data.name ? { name: parsed.data.name } : {}),
        ...(parsed.data.brandName ? { brandName: parsed.data.brandName } : {}),
        ...(parsed.data.allowedRedirectDomains !== undefined
          ? {
              allowedRedirectDomains: parsed.data.allowedRedirectDomains.map((d) =>
                d.trim().toLowerCase(),
              ),
            }
          : {}),
      },
    });

    await this.audit.record({
      organizationId: updated.id,
      actorUserId: req.merchantAuth!.userId,
      actorScope: 'MERCHANT',
      action: 'organization.settings_updated',
      targetType: 'Organization',
      targetId: updated.id,
      ipAddress: req.ip,
    });

    return { organization: updated };
  }

  @Get('team')
  @RequirePermissions(PERMISSIONS.TEAM_READ)
  async listTeam(@Req() req: RequestWithAuth) {
    const [members, invitations] = await Promise.all([
      this.prisma.membership.findMany({
        where: { organizationId: req.merchantAuth!.organizationId },
        include: {
          user: { select: { id: true, email: true, fullName: true, status: true } },
        },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.invitation.findMany({
        where: {
          organizationId: req.merchantAuth!.organizationId,
          acceptedAt: null,
          expiresAt: { gt: new Date() },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    return {
      members: members.map((m) => ({
        id: m.id,
        userId: m.user.id,
        email: m.user.email,
        fullName: m.user.fullName,
        role: m.role,
        joinedAt: m.createdAt,
      })),
      invitations: invitations.map((i) => ({
        id: i.id,
        email: i.email,
        role: i.role,
        expiresAt: i.expiresAt,
        createdAt: i.createdAt,
      })),
    };
  }

  @Post('team/invitations')
  @RequirePermissions(PERMISSIONS.TEAM_MANAGE)
  async inviteMember(@Req() req: RequestWithAuth, @Body() body: unknown) {
    const parsed = inviteMemberSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Invalid invitation');
    }

    const rawToken = generateOpaqueToken(24);
    const inv = await this.prisma.invitation.create({
      data: {
        organizationId: req.merchantAuth!.organizationId,
        email: parsed.data.email.toLowerCase().trim(),
        role: parsed.data.role as OrgRole,
        tokenHash: sha256Hex(rawToken),
        invitedByUserId: req.merchantAuth!.userId,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });

    await this.audit.record({
      organizationId: req.merchantAuth!.organizationId,
      actorUserId: req.merchantAuth!.userId,
      actorScope: 'MERCHANT',
      action: 'team.invitation_created',
      targetType: 'Invitation',
      targetId: inv.id,
      metadata: { email: inv.email, role: inv.role },
      ipAddress: req.ip,
    });

    return {
      invitation: {
        id: inv.id,
        email: inv.email,
        role: inv.role,
        expiresAt: inv.expiresAt,
        ...(process.env.NODE_ENV !== 'production' ? { devInviteToken: rawToken } : {}),
      },
    };
  }

  @Patch('team/members/:id')
  @RequirePermissions(PERMISSIONS.TEAM_MANAGE)
  async updateRole(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const parsed = updateRoleSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException('Valid role required');
    }
    const existing = await this.prisma.membership.findFirst({
      where: { id, organizationId: req.merchantAuth!.organizationId },
    });
    if (!existing) {
      throw new NotFoundException('Membership not found');
    }
    const updated = await this.prisma.membership.update({
      where: { id: existing.id },
      data: { role: parsed.data.role as OrgRole },
    });
    await this.audit.record({
      organizationId: req.merchantAuth!.organizationId,
      actorUserId: req.merchantAuth!.userId,
      actorScope: 'MERCHANT',
      action: 'team.role_updated',
      targetType: 'Membership',
      targetId: updated.id,
      metadata: { role: updated.role },
      ipAddress: req.ip,
    });
    return { membership: updated };
  }

  @Delete('team/members/:id')
  @RequirePermissions(PERMISSIONS.TEAM_MANAGE)
  async removeMember(@Req() req: RequestWithAuth, @Param('id') id: string) {
    const existing = await this.prisma.membership.findFirst({
      where: { id, organizationId: req.merchantAuth!.organizationId },
    });
    if (!existing) {
      throw new NotFoundException('Membership not found');
    }
    if (existing.userId === req.merchantAuth!.userId) {
      throw new BadRequestException('Cannot remove your own membership');
    }
    await this.prisma.membership.delete({ where: { id: existing.id } });
    await this.audit.record({
      organizationId: req.merchantAuth!.organizationId,
      actorUserId: req.merchantAuth!.userId,
      actorScope: 'MERCHANT',
      action: 'team.member_removed',
      targetType: 'Membership',
      targetId: existing.id,
      ipAddress: req.ip,
    });
    return { removed: true };
  }

  @Get('audit-logs')
  @RequirePermissions(PERMISSIONS.AUDIT_READ)
  async listAuditLogs(@Req() req: RequestWithAuth) {
    const events = await this.prisma.auditEvent.findMany({
      where: { organizationId: req.merchantAuth!.organizationId },
      include: { actorUser: { select: { email: true, fullName: true } } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return {
      auditEvents: events.map((e) => ({
        id: e.id,
        action: e.action,
        actorScope: e.actorScope,
        actorEmail: e.actorUser?.email ?? null,
        targetType: e.targetType,
        targetId: e.targetId,
        metadata: e.metadataJson,
        createdAt: e.createdAt,
      })),
    };
  }
}

@Module({
  controllers: [OrganizationsController],
})
export class OrganizationsModule {}
