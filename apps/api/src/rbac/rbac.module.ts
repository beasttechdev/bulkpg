import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Global,
  Injectable,
  Module,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { roleHasPermissions, type OrgRole, type Permission } from '@payorch/contracts';
import { PrismaService } from '../prisma/prisma.module';
import { sha256Hex } from '../common/crypto';

export const MERCHANT_COOKIE_NAME = 'payorch_merchant_session';
export const ADMIN_COOKIE_NAME = 'payorch_admin_session';

export interface AuthenticatedMerchantContext {
  sessionId: string;
  userId: string;
  email: string;
  fullName: string;
  organizationId: string;
  organizationName: string;
  organizationSlug: string;
  role: OrgRole;
  liveApproved: boolean;
}

export interface AuthenticatedAdminContext {
  sessionId: string;
  userId: string;
  email: string;
  fullName: string;
  mfaVerified: boolean;
}

export interface RequestWithAuth extends Request {
  merchantAuth?: AuthenticatedMerchantContext;
  adminAuth?: AuthenticatedAdminContext;
}

export const PERMISSIONS_METADATA_KEY = 'payorch_required_permissions';
export const RequirePermissions = (...permissions: Permission[]) =>
  SetMetadata(PERMISSIONS_METADATA_KEY, permissions);

function extractToken(req: Request, cookieName: string): string | null {
  const fromCookie = (req.cookies as Record<string, string | undefined> | undefined)?.[cookieName];
  if (fromCookie) return fromCookie;
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return null;
}

@Injectable()
export class MerchantAuthGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<RequestWithAuth>();
    const rawToken = extractToken(req, MERCHANT_COOKIE_NAME);
    if (!rawToken) {
      throw new UnauthorizedException('Merchant authentication required');
    }

    const session = await this.prisma.authSession.findUnique({
      where: { tokenHash: sha256Hex(rawToken) },
      include: {
        user: true,
        organization: true,
      },
    });

    if (
      !session ||
      session.scope !== 'MERCHANT' ||
      session.revokedAt !== null ||
      session.expiresAt.getTime() <= Date.now() ||
      session.user.status !== 'ACTIVE' ||
      !session.organizationId ||
      !session.organization ||
      session.organization.status !== 'ACTIVE'
    ) {
      throw new UnauthorizedException('Invalid or expired merchant session');
    }

    const membership = await this.prisma.membership.findUnique({
      where: {
        organizationId_userId: {
          organizationId: session.organizationId,
          userId: session.userId,
        },
      },
    });

    if (!membership) {
      throw new ForbiddenException('Active organization membership required');
    }

    req.merchantAuth = {
      sessionId: session.id,
      userId: session.user.id,
      email: session.user.email,
      fullName: session.user.fullName,
      organizationId: session.organization.id,
      organizationName: session.organization.name,
      organizationSlug: session.organization.slug,
      role: membership.role as OrgRole,
      liveApproved: session.organization.liveApproved,
    };
    return true;
  }
}

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<Permission[] | undefined>(
      PERMISSIONS_METADATA_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!required || required.length === 0) {
      return true;
    }

    const req = context.switchToHttp().getRequest<RequestWithAuth>();
    if (!req.merchantAuth) {
      throw new UnauthorizedException('Merchant authentication required');
    }
    if (!roleHasPermissions(req.merchantAuth.role, required)) {
      throw new ForbiddenException('Insufficient permissions for this action');
    }
    return true;
  }
}

@Injectable()
export class PlatformAdminGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<RequestWithAuth>();
    const rawToken = extractToken(req, ADMIN_COOKIE_NAME);
    if (!rawToken) {
      throw new UnauthorizedException('Platform super-admin authentication required');
    }

    const session = await this.prisma.authSession.findUnique({
      where: { tokenHash: sha256Hex(rawToken) },
      include: { user: true },
    });

    if (
      !session ||
      session.scope !== 'PLATFORM_ADMIN' ||
      session.revokedAt !== null ||
      session.expiresAt.getTime() <= Date.now() ||
      session.user.status !== 'ACTIVE' ||
      !session.user.isPlatformSuperAdmin
    ) {
      throw new UnauthorizedException('Invalid or expired platform admin session');
    }

    if (session.user.mfaEnabled && !session.mfaVerified) {
      throw new ForbiddenException('MFA verification required for super-admin session');
    }

    req.adminAuth = {
      sessionId: session.id,
      userId: session.user.id,
      email: session.user.email,
      fullName: session.user.fullName,
      mfaVerified: session.mfaVerified,
    };
    return true;
  }
}

@Global()
@Module({
  providers: [MerchantAuthGuard, PermissionsGuard, PlatformAdminGuard],
  exports: [MerchantAuthGuard, PermissionsGuard, PlatformAdminGuard],
})
export class RbacModule {}
