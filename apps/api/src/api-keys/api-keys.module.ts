import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Global,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Environment } from '@payorch/db';
import { PERMISSIONS, roleHasPermissions } from '@payorch/contracts';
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

const createKeySchema = z.object({
  name: z.string().min(2).max(100),
  environment: z.enum(['SANDBOX', 'LIVE']),
  expiresInDays: z.number().int().min(1).max(365).optional(),
});

@Injectable()
export class ApiKeysService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async authenticateUserToken(rawToken: string) {
    if (!rawToken || rawToken.length < 10) return null;
    const keyHash = sha256Hex(rawToken);
    const key = await this.prisma.apiKey.findUnique({
      where: { keyHash },
      include: { organization: true },
    });
    if (!key) return null;
    if (key.revokedAt !== null) return null;
    if (key.expiresAt && key.expiresAt.getTime() <= Date.now()) return null;

    await this.prisma.apiKey.update({
      where: { id: key.id },
      data: { lastUsedAt: new Date() },
    });

    return key;
  }

  async listKeys(organizationId: string) {
    const keys = await this.prisma.apiKey.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
    });
    return keys.map((k) => ({
      id: k.id,
      name: k.name,
      environment: k.environment,
      maskedKey: `${k.keyPrefix}••••••••••••`,
      scopes: k.scopes,
      expiresAt: k.expiresAt,
      lastUsedAt: k.lastUsedAt,
      revokedAt: k.revokedAt,
      createdAt: k.createdAt,
    }));
  }

  async createKey(
    ctx: NonNullable<RequestWithAuth['merchantAuth']>,
    body: unknown,
    ipAddress?: string,
  ) {
    const parsed = createKeySchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Invalid API key input');
    }
    const { name, environment, expiresInDays } = parsed.data;

    if (environment === 'LIVE') {
      if (!roleHasPermissions(ctx.role, [PERMISSIONS.API_KEYS_MANAGE_LIVE])) {
        throw new ForbiddenException('Insufficient permissions to create LIVE API keys');
      }
      if (!ctx.liveApproved) {
        throw new ForbiddenException(
          'Live environment requires operational approval before creating LIVE API keys',
        );
      }
      const sub = await this.prisma.subscription.findFirst({
        where: { organizationId: ctx.organizationId },
        include: { plan: true },
        orderBy: { createdAt: 'desc' },
      });
      if (!sub?.plan.liveAccessEnabled) {
        throw new ForbiddenException('Current subscription plan does not enable LIVE keys');
      }
      const liveConn = await this.prisma.providerConnection.findFirst({
        where: {
          organizationId: ctx.organizationId,
          environment: 'LIVE',
          status: 'ACTIVE',
          deletedAt: null,
        },
      });
      if (!liveConn) {
        throw new ForbiddenException('An active LIVE provider connection is required first');
      }
    } else if (!roleHasPermissions(ctx.role, [PERMISSIONS.API_KEYS_MANAGE_TEST])) {
      throw new ForbiddenException('Insufficient permissions to create SANDBOX API keys');
    }

    const prefixTag = environment === 'LIVE' ? 'tok_live_' : 'tok_test_';
    const rawToken = `${prefixTag}${generateOpaqueToken(24)}`;
    const keyPrefix = rawToken.slice(0, 14);
    const expiresAt = expiresInDays
      ? new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000)
      : null;

    const created = await this.prisma.apiKey.create({
      data: {
        organizationId: ctx.organizationId,
        environment: environment as Environment,
        name,
        keyPrefix,
        keyHash: sha256Hex(rawToken),
        expiresAt,
        createdByUserId: ctx.userId,
      },
    });

    await this.audit.record({
      organizationId: ctx.organizationId,
      actorUserId: ctx.userId,
      actorScope: 'MERCHANT',
      action: 'api_key.created',
      targetType: 'ApiKey',
      targetId: created.id,
      metadata: { environment, name, keyPrefix },
      ipAddress,
    });

    return {
      id: created.id,
      name: created.name,
      environment: created.environment,
      maskedKey: `${created.keyPrefix}••••••••••••`,
      plainTokenOnce: rawToken,
      warning:
        'Copy this API token now. For your security, it will never be displayed again.',
      expiresAt: created.expiresAt,
      createdAt: created.createdAt,
    };
  }

  async revokeKey(
    ctx: NonNullable<RequestWithAuth['merchantAuth']>,
    keyId: string,
    ipAddress?: string,
  ) {
    const key = await this.prisma.apiKey.findFirst({
      where: { id: keyId, organizationId: ctx.organizationId },
    });
    if (!key) {
      throw new NotFoundException('API key not found');
    }

    const needed =
      key.environment === 'LIVE'
        ? PERMISSIONS.API_KEYS_MANAGE_LIVE
        : PERMISSIONS.API_KEYS_MANAGE_TEST;
    if (!roleHasPermissions(ctx.role, [needed])) {
      throw new ForbiddenException('Insufficient permissions to revoke this API key');
    }

    await this.prisma.apiKey.update({
      where: { id: key.id },
      data: { revokedAt: new Date() },
    });

    await this.audit.record({
      organizationId: ctx.organizationId,
      actorUserId: ctx.userId,
      actorScope: 'MERCHANT',
      action: 'api_key.revoked',
      targetType: 'ApiKey',
      targetId: key.id,
      metadata: { environment: key.environment, keyPrefix: key.keyPrefix },
      ipAddress,
    });

    return { revoked: true };
  }
}

@Controller('api/v1/api-keys')
@UseGuards(MerchantAuthGuard, PermissionsGuard)
export class ApiKeysController {
  constructor(private readonly apiKeys: ApiKeysService) {}

  @Get()
  @RequirePermissions(PERMISSIONS.API_KEYS_READ)
  async list(@Req() req: RequestWithAuth) {
    const keys = await this.apiKeys.listKeys(req.merchantAuth!.organizationId);
    return { apiKeys: keys };
  }

  @Post()
  @RequirePermissions(PERMISSIONS.API_KEYS_READ)
  async create(@Req() req: RequestWithAuth, @Body() body: unknown) {
    const apiKey = await this.apiKeys.createKey(req.merchantAuth!, body, req.ip);
    return { apiKey };
  }

  @Delete(':id')
  @RequirePermissions(PERMISSIONS.API_KEYS_READ)
  async revoke(@Req() req: RequestWithAuth, @Param('id') id: string) {
    return this.apiKeys.revokeKey(req.merchantAuth!, id, req.ip);
  }
}

@Global()
@Module({
  controllers: [ApiKeysController],
  providers: [ApiKeysService],
  exports: [ApiKeysService],
})
export class ApiKeysModule {}
