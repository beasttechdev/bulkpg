import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.module';
import {
  ADMIN_COOKIE_NAME,
  MERCHANT_COOKIE_NAME,
  MerchantAuthGuard,
  PlatformAdminGuard,
  type RequestWithAuth,
} from '../rbac/rbac.module';
import {
  decryptString,
  encryptString,
  generateOpaqueToken,
  generateTotpSecret,
  hashPassword,
  sha256Hex,
  verifyPassword,
  verifyTotpCode,
} from '../common/crypto';

const registerSchema = z.object({
  email: z.string().email().max(200),
  fullName: z.string().min(2).max(120),
  password: z.string().min(8).max(128),
  organizationName: z.string().min(2).max(120),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  organizationSlug: z.string().optional(),
  totpCode: z.string().optional(),
});

const forgotPasswordSchema = z.object({
  email: z.string().email(),
});

const resetPasswordSchema = z.object({
  token: z.string().min(16),
  newPassword: z.string().min(8).max(128),
});

const acceptInviteSchema = z.object({
  fullName: z.string().min(2).max(120).optional(),
  password: z.string().min(8).max(128).optional(),
});

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  const suffix = generateOpaqueToken(3).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5);
  return `${base || 'org'}-${suffix}`;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  private cookieOptions() {
    const useSecureCookie =
      process.env.NODE_ENV === 'production' &&
      (process.env.APP_BASE_URL ?? '').startsWith('https://');
    return {
      httpOnly: true,
      sameSite: 'lax' as const,
      secure: useSecureCookie,
      path: '/',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    };
  }

  async registerMerchant(body: unknown, req: Request, res: Response) {
    const parsed = registerSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Invalid registration data');
    }
    const email = parsed.data.email.toLowerCase().trim();
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) {
      throw new BadRequestException('An account with this email already exists');
    }

    const now = new Date();
    const in14Days = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);

    const starterPlan = await this.prisma.plan.upsert({
      where: { code: 'starter-sandbox' },
      update: {},
      create: {
        code: 'starter-sandbox',
        name: 'Starter Sandbox',
        description: 'Default trial sandbox plan',
        pricePaise: 0n,
        intervalDays: 30,
        monthlyOrderLimit: 500,
        rateLimitPerMinute: 60,
        liveAccessEnabled: false,
      },
    });

    const user = await this.prisma.user.create({
      data: {
        email,
        fullName: parsed.data.fullName.trim(),
        passwordHash: hashPassword(parsed.data.password),
      },
    });

    const org = await this.prisma.organization.create({
      data: {
        name: parsed.data.organizationName.trim(),
        slug: slugify(parsed.data.organizationName),
        brandName: parsed.data.organizationName.trim(),
        status: 'ACTIVE',
      },
    });

    await this.prisma.membership.create({
      data: {
        organizationId: org.id,
        userId: user.id,
        role: 'OWNER',
      },
    });

    await this.prisma.subscription.create({
      data: {
        organizationId: org.id,
        planId: starterPlan.id,
        status: 'TRIAL',
        currentPeriodStart: now,
        currentPeriodEnd: in14Days,
      },
    });

    const verifyRaw = generateOpaqueToken(24);
    await this.prisma.verificationToken.create({
      data: {
        userId: user.id,
        type: 'EMAIL_VERIFY',
        tokenHash: sha256Hex(verifyRaw),
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      },
    });

    const sessionToken = generateOpaqueToken(32);
    await this.prisma.authSession.create({
      data: {
        userId: user.id,
        organizationId: org.id,
        scope: 'MERCHANT',
        tokenHash: sha256Hex(sessionToken),
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'] ?? null,
        expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
      },
    });

    res.cookie(MERCHANT_COOKIE_NAME, sessionToken, this.cookieOptions());

    await this.audit.record({
      organizationId: org.id,
      actorUserId: user.id,
      actorScope: 'MERCHANT',
      action: 'auth.registered',
      targetType: 'Organization',
      targetId: org.id,
      ipAddress: req.ip,
    });

    return {
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        emailVerified: false,
      },
      organization: {
        id: org.id,
        name: org.name,
        slug: org.slug,
        role: 'OWNER',
      },
      // Returned in non-production for local verification/tests only
      ...(process.env.NODE_ENV !== 'production' ? { devEmailVerifyToken: verifyRaw } : {}),
    };
  }

  async loginMerchant(body: unknown, req: Request, res: Response) {
    const parsed = loginSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException('Valid email and password are required');
    }
    const email = parsed.data.email.toLowerCase().trim();
    const user = await this.prisma.user.findUnique({
      where: { email },
      include: {
        memberships: {
          include: { organization: true },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!user || !verifyPassword(parsed.data.password, user.passwordHash)) {
      throw new UnauthorizedException('Invalid email or password');
    }
    if (user.status !== 'ACTIVE') {
      throw new ForbiddenException('Account is suspended');
    }

    const activeMemberships = user.memberships.filter(
      (m) => m.organization.status === 'ACTIVE' && m.organization.deletedAt === null,
    );
    const chosen = parsed.data.organizationSlug
      ? activeMemberships.find((m) => m.organization.slug === parsed.data.organizationSlug)
      : activeMemberships[0];

    if (!chosen) {
      throw new ForbiddenException('No active organization membership found');
    }

    const sessionToken = generateOpaqueToken(32);
    await this.prisma.authSession.create({
      data: {
        userId: user.id,
        organizationId: chosen.organizationId,
        scope: 'MERCHANT',
        tokenHash: sha256Hex(sessionToken),
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'] ?? null,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });

    res.cookie(MERCHANT_COOKIE_NAME, sessionToken, this.cookieOptions());

    await this.audit.record({
      organizationId: chosen.organizationId,
      actorUserId: user.id,
      actorScope: 'MERCHANT',
      action: 'auth.login',
      targetType: 'User',
      targetId: user.id,
      ipAddress: req.ip,
    });

    return {
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        emailVerified: Boolean(user.emailVerifiedAt),
      },
      organization: {
        id: chosen.organization.id,
        name: chosen.organization.name,
        slug: chosen.organization.slug,
        role: chosen.role,
        liveApproved: chosen.organization.liveApproved,
      },
    };
  }

  async logoutMerchant(req: RequestWithAuth, res: Response) {
    if (req.merchantAuth) {
      await this.prisma.authSession.update({
        where: { id: req.merchantAuth.sessionId },
        data: { revokedAt: new Date() },
      });
    }
    res.clearCookie(MERCHANT_COOKIE_NAME, { path: '/' });
    return { ok: true };
  }

  async verifyEmail(token: string) {
    const rec = await this.prisma.verificationToken.findUnique({
      where: { tokenHash: sha256Hex(token) },
    });
    if (!rec || rec.type !== 'EMAIL_VERIFY' || rec.usedAt || rec.expiresAt.getTime() < Date.now()) {
      throw new BadRequestException('Invalid or expired verification token');
    }
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: rec.userId },
        data: { emailVerifiedAt: new Date() },
      }),
      this.prisma.verificationToken.update({
        where: { id: rec.id },
        data: { usedAt: new Date() },
      }),
    ]);
    return { verified: true };
  }

  async forgotPassword(body: unknown) {
    const parsed = forgotPasswordSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException('Valid email is required');
    }
    const email = parsed.data.email.toLowerCase().trim();
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) {
      // Do not enumerate emails
      return {
        message: 'If an account matches this email, password recovery instructions have been issued.',
      };
    }

    const rawToken = generateOpaqueToken(24);
    await this.prisma.verificationToken.create({
      data: {
        userId: user.id,
        type: 'PASSWORD_RESET',
        tokenHash: sha256Hex(rawToken),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });

    return {
      message: 'If an account matches this email, password recovery instructions have been issued.',
      ...(process.env.NODE_ENV !== 'production' ? { devResetToken: rawToken } : {}),
    };
  }

  async resetPassword(body: unknown) {
    const parsed = resetPasswordSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Invalid reset request');
    }
    const rec = await this.prisma.verificationToken.findUnique({
      where: { tokenHash: sha256Hex(parsed.data.token) },
    });
    if (!rec || rec.type !== 'PASSWORD_RESET' || rec.usedAt || rec.expiresAt.getTime() < Date.now()) {
      throw new BadRequestException('Invalid or expired password reset token');
    }

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: rec.userId },
        data: { passwordHash: hashPassword(parsed.data.newPassword) },
      }),
      this.prisma.verificationToken.update({
        where: { id: rec.id },
        data: { usedAt: new Date() },
      }),
      this.prisma.authSession.updateMany({
        where: { userId: rec.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);

    return { reset: true };
  }

  async acceptInvitation(token: string, body: unknown, req: Request, res: Response) {
    const parsed = acceptInviteSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Invalid input');
    }
    const invite = await this.prisma.invitation.findUnique({
      where: { tokenHash: sha256Hex(token) },
      include: { organization: true },
    });
    if (!invite || invite.acceptedAt || invite.expiresAt.getTime() < Date.now()) {
      throw new NotFoundException('Invitation is invalid or expired');
    }

    let user = await this.prisma.user.findUnique({ where: { email: invite.email } });
    if (!user) {
      if (!parsed.data.fullName || !parsed.data.password) {
        throw new BadRequestException('Full name and password are required to create your account');
      }
      user = await this.prisma.user.create({
        data: {
          email: invite.email,
          fullName: parsed.data.fullName.trim(),
          passwordHash: hashPassword(parsed.data.password),
          emailVerifiedAt: new Date(),
        },
      });
    }

    await this.prisma.membership.upsert({
      where: {
        organizationId_userId: {
          organizationId: invite.organizationId,
          userId: user.id,
        },
      },
      update: { role: invite.role },
      create: {
        organizationId: invite.organizationId,
        userId: user.id,
        role: invite.role,
      },
    });

    await this.prisma.invitation.update({
      where: { id: invite.id },
      data: { acceptedAt: new Date() },
    });

    const sessionToken = generateOpaqueToken(32);
    await this.prisma.authSession.create({
      data: {
        userId: user.id,
        organizationId: invite.organizationId,
        scope: 'MERCHANT',
        tokenHash: sha256Hex(sessionToken),
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'] ?? null,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });

    res.cookie(MERCHANT_COOKIE_NAME, sessionToken, this.cookieOptions());

    await this.audit.record({
      organizationId: invite.organizationId,
      actorUserId: user.id,
      actorScope: 'MERCHANT',
      action: 'invitation.accepted',
      targetType: 'Invitation',
      targetId: invite.id,
      metadata: { role: invite.role },
      ipAddress: req.ip,
    });

    return {
      accepted: true,
      organization: {
        id: invite.organization.id,
        name: invite.organization.name,
        slug: invite.organization.slug,
        role: invite.role,
      },
    };
  }

  // --- Platform Super-Admin Separate Auth ---

  async loginAdmin(body: unknown, req: Request, res: Response) {
    const parsed = loginSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException('Valid email and password are required');
    }
    const email = parsed.data.email.toLowerCase().trim();
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (
      !user ||
      !user.isPlatformSuperAdmin ||
      user.status !== 'ACTIVE' ||
      !verifyPassword(parsed.data.password, user.passwordHash)
    ) {
      throw new UnauthorizedException('Invalid super-admin credentials');
    }

    let mfaVerified = !user.mfaEnabled;
    if (user.mfaEnabled) {
      if (!parsed.data.totpCode || !user.mfaSecretEnc) {
        throw new ForbiddenException('MFA TOTP code required');
      }
      const secret = decryptString(user.mfaSecretEnc);
      if (!verifyTotpCode(secret, parsed.data.totpCode)) {
        throw new UnauthorizedException('Invalid MFA TOTP code');
      }
      mfaVerified = true;
    }

    const sessionToken = generateOpaqueToken(32);
    await this.prisma.authSession.create({
      data: {
        userId: user.id,
        organizationId: null,
        scope: 'PLATFORM_ADMIN',
        tokenHash: sha256Hex(sessionToken),
        mfaVerified,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'] ?? null,
        expiresAt: new Date(Date.now() + 12 * 60 * 60 * 1000),
      },
    });

    res.cookie(ADMIN_COOKIE_NAME, sessionToken, {
      ...this.cookieOptions(),
      maxAge: 12 * 60 * 60 * 1000,
    });

    await this.audit.record({
      actorUserId: user.id,
      actorScope: 'PLATFORM_ADMIN',
      action: 'admin_auth.login',
      targetType: 'User',
      targetId: user.id,
      ipAddress: req.ip,
    });

    return {
      admin: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        mfaEnabled: user.mfaEnabled,
      },
    };
  }

  async setupAdminMfa(userId: string) {
    const secret = generateTotpSecret();
    await this.prisma.user.update({
      where: { id: userId },
      data: { mfaSecretEnc: encryptString(secret) },
    });
    return {
      secret,
      otpauthUri: `otpauth://totp/PayOrchAdmin?secret=${secret}&issuer=PayOrch`,
    };
  }

  async verifyAdminMfa(userId: string, sessionId: string, code: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user?.mfaSecretEnc) {
      throw new BadRequestException('MFA setup not initiated');
    }
    const secret = decryptString(user.mfaSecretEnc);
    if (!verifyTotpCode(secret, code)) {
      throw new UnauthorizedException('Invalid TOTP code');
    }
    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: userId }, data: { mfaEnabled: true } }),
      this.prisma.authSession.update({ where: { id: sessionId }, data: { mfaVerified: true } }),
    ]);
    return { mfaEnabled: true };
  }
}

@Controller('api/v1/auth')
export class MerchantAuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('register')
  async register(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.auth.registerMerchant(body, req, res);
  }

  @Post('login')
  async login(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.auth.loginMerchant(body, req, res);
  }

  @Post('logout')
  @UseGuards(MerchantAuthGuard)
  async logout(@Req() req: RequestWithAuth, @Res({ passthrough: true }) res: Response) {
    return this.auth.logoutMerchant(req, res);
  }

  @Get('me')
  @UseGuards(MerchantAuthGuard)
  me(@Req() req: RequestWithAuth) {
    return { session: req.merchantAuth };
  }

  @Post('verify-email')
  async verifyEmail(@Body() body: { token?: string }) {
    if (!body?.token) throw new BadRequestException('token is required');
    return this.auth.verifyEmail(body.token);
  }

  @Post('forgot-password')
  async forgotPassword(@Body() body: unknown) {
    return this.auth.forgotPassword(body);
  }

  @Post('reset-password')
  async resetPassword(@Body() body: unknown) {
    return this.auth.resetPassword(body);
  }

  @Post('invitations/:token/accept')
  async acceptInvite(
    @Param('token') token: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.auth.acceptInvitation(token, body, req, res);
  }
}

@Controller('api/v1/admin/auth')
export class AdminAuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly prisma: PrismaService,
  ) {}

  @Post('login')
  async login(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.auth.loginAdmin(body, req, res);
  }

  @Post('logout')
  @UseGuards(PlatformAdminGuard)
  async logout(@Req() req: RequestWithAuth, @Res({ passthrough: true }) res: Response) {
    if (req.adminAuth) {
      await this.prisma.authSession.update({
        where: { id: req.adminAuth.sessionId },
        data: { revokedAt: new Date() },
      });
    }
    res.clearCookie(ADMIN_COOKIE_NAME, { path: '/' });
    return { ok: true };
  }

  @Get('me')
  @UseGuards(PlatformAdminGuard)
  me(@Req() req: RequestWithAuth) {
    return { admin: req.adminAuth };
  }

  @Post('mfa/setup')
  @UseGuards(PlatformAdminGuard)
  setupMfa(@Req() req: RequestWithAuth) {
    return this.auth.setupAdminMfa(req.adminAuth!.userId);
  }

  @Post('mfa/verify')
  @UseGuards(PlatformAdminGuard)
  verifyMfa(@Req() req: RequestWithAuth, @Body() body: { code?: string }) {
    if (!body?.code) throw new BadRequestException('code is required');
    return this.auth.verifyAdminMfa(req.adminAuth!.userId, req.adminAuth!.sessionId, body.code);
  }
}

@Module({
  controllers: [MerchantAuthController, AdminAuthController],
  providers: [AuthService],
})
export class AuthModule {}
