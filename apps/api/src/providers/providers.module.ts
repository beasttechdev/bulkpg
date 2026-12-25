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
import type { Environment, Prisma, ProviderConnectionStatus } from '@payorch/db';
import {
  PERMISSIONS,
  ProviderAdapterError,
  type PaymentProviderAdapter,
  type ProviderConnectionContext,
} from '@payorch/contracts';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.module';
import { SecretVaultService } from '../vault/vault.module';
import {
  MerchantAuthGuard,
  PermissionsGuard,
  RequirePermissions,
  type RequestWithAuth,
} from '../rbac/rbac.module';
import { loadAndValidateEnv } from '../config/env';
import { MockPaymentProviderAdapter } from './mock.adapter';
import { SecondaryMockProviderAdapter } from './mock-secondary.adapter';
import { PaytmProviderAdapter } from './paytm.adapter';

@Injectable()
export class ProviderRegistry {
  private readonly adapters = new Map<string, PaymentProviderAdapter>();
  private readonly env = loadAndValidateEnv();

  constructor() {
    if (this.env.NODE_ENV !== 'production' && this.env.ALLOW_MOCK_PROVIDER) {
      const mock = new MockPaymentProviderAdapter();
      const mockSecondary = new SecondaryMockProviderAdapter();
      this.adapters.set(mock.code, mock);
      this.adapters.set(mockSecondary.code, mockSecondary);
    }
    const paytm = new PaytmProviderAdapter();
    this.adapters.set(paytm.code, paytm);
  }

  registerAdapter(adapter: PaymentProviderAdapter): void {
    this.adapters.set(adapter.code, adapter);
  }

  getAdapter(code: string): PaymentProviderAdapter {
    const adapter = this.adapters.get(code);
    if (!adapter) {
      throw new BadRequestException(`Provider adapter "${code}" is not registered on this server`);
    }
    return adapter;
  }

  listRegisteredAdapters(): PaymentProviderAdapter[] {
    return Array.from(this.adapters.values());
  }
}

const upsertConnectionSchema = z.object({
  environment: z.enum(['SANDBOX', 'LIVE']),
  providerCode: z.string().min(2).max(64),
  merchantEntityRef: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,64}$/, 'merchantEntityRef must be alphanumeric')
    .optional()
    .default('default'),
  businessUnit: z.string().min(1).max(64).optional().default('default'),
  displayLabel: z.string().min(2).max(120),
  isDefault: z.boolean().optional().default(false),
  priority: z.number().int().min(1).max(1000).optional().default(100),
  callbackRegistered: z.boolean().optional().default(false),
  config: z.record(z.unknown()).optional().default({}),
  credentials: z.record(z.string()).default({}),
});

const rotateCredentialsSchema = z.object({
  credentials: z.record(z.string()).refine((v) => Object.keys(v).length > 0, {
    message: 'New credentials object is required',
  }),
});

const lifecycleActionSchema = z.object({
  action: z.enum(['suspend', 'disconnect', 'reconnect', 'set_default']),
  credentials: z.record(z.string()).optional(),
});

@Injectable()
export class ProvidersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: ProviderRegistry,
    private readonly vault: SecretVaultService,
    private readonly audit: AuditService,
  ) {}

  async buildConnectionContext(
    connection: {
      id: string;
      organizationId: string;
      environment: Environment;
      providerCode: string;
      merchantEntityRef: string;
      providerAccountRef: string | null;
      version: number;
      configJson: unknown;
      credentialsEnc: string;
      credentialsRevokedAt: Date | null;
    },
    reason = 'provider_operation',
  ): Promise<ProviderConnectionContext> {
    if (connection.credentialsRevokedAt) {
      throw new ProviderAdapterError(
        'AUTHENTICATION',
        'Provider connection credentials have been revoked; reconnect required.',
      );
    }

    const secretRec = await this.vault.readSecret({
      organizationId: connection.organizationId,
      environment: connection.environment,
      ownerType: 'PROVIDER_CONNECTION',
      ownerId: connection.id,
      fallbackCiphertext: connection.credentialsEnc,
      reason,
    });

    if (!secretRec) {
      throw new ProviderAdapterError(
        'AUTHENTICATION',
        'Provider credentials are unavailable or revoked in the vault.',
      );
    }

    const rawCreds = JSON.parse(secretRec.plaintext) as Record<string, string>;
    return {
      connectionId: connection.id,
      organizationId: connection.organizationId,
      environment: connection.environment,
      providerCode: connection.providerCode,
      connectionVersion: connection.version,
      merchantEntityRef: connection.merchantEntityRef,
      providerAccountRef: connection.providerAccountRef,
      config: (connection.configJson as Record<string, unknown>) ?? {},
      credentials: rawCreds,
    };
  }

  async listCatalog() {
    const items = await this.prisma.providerCatalog.findMany({
      orderBy: { code: 'asc' },
    });
    return items.map((item) => ({
      code: item.code,
      displayName: item.displayName,
      description: item.description,
      integrationType: item.integrationType,
      operationalStatus: item.operationalStatus,
      prerequisites: item.prerequisitesJson,
      docsUrl: item.docsUrl,
      isGloballyEnabled: item.isGloballyEnabled,
      supportsSandbox: item.supportsSandbox,
      supportsLive: item.supportsLive,
      capabilities: item.capabilitiesJson,
    }));
  }

  async listMerchantConnections(organizationId: string) {
    const connections = await this.prisma.providerConnection.findMany({
      where: { organizationId, deletedAt: null },
      include: { providerCatalog: true },
      orderBy: [{ environment: 'asc' }, { isDefault: 'desc' }, { priority: 'asc' }],
    });

    // Strictly masked read API — NEVER exposes credentialsEnc or vault values
    return connections.map((c) => ({
      id: c.id,
      environment: c.environment,
      providerCode: c.providerCode,
      providerName: c.providerCatalog.displayName,
      operationalStatus: c.providerCatalog.operationalStatus,
      merchantEntityRef: c.merchantEntityRef,
      businessUnit: c.businessUnit,
      displayLabel: c.displayLabel,
      status: c.status,
      isDefault: c.isDefault,
      priority: c.priority,
      verifiedIdentityMasked: c.verifiedIdentityMasked,
      lastVerifiedAt: c.lastVerifiedAt,
      verificationBlockedReason: c.verificationBlockedReason,
      callbackRegistered: c.callbackRegistered,
      credentialKeyVersion: c.credentialKeyVersion,
      credentialsRevoked: Boolean(c.credentialsRevokedAt),
      config: c.configJson,
      version: c.version,
      healthStatus: c.healthStatus,
      lastCheckedAt: c.lastCheckedAt,
      capabilities: c.providerCatalog.capabilitiesJson,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    }));
  }

  async upsertConnection(
    organizationId: string,
    actorUserId: string,
    body: unknown,
    ipAddress?: string,
  ) {
    const parsed = upsertConnectionSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Invalid connection input');
    }

    const {
      environment,
      providerCode,
      merchantEntityRef,
      businessUnit,
      displayLabel,
      isDefault,
      priority,
      callbackRegistered,
      config,
      credentials,
    } = parsed.data;

    const catalog = await this.prisma.providerCatalog.findUnique({
      where: { code: providerCode },
    });
    if (!catalog || !catalog.isGloballyEnabled) {
      throw new BadRequestException('Selected provider is not currently enabled in the catalog');
    }

    const adapter = this.registry.getAdapter(providerCode);

    // Block LIVE setup for sandbox-only providers like mock/mock_secondary
    if (environment === 'LIVE' && !catalog.supportsLive) {
      throw new BadRequestException('Selected provider does not support LIVE environment');
    }

    const existing = await this.prisma.providerConnection.findUnique({
      where: {
        organizationId_environment_providerCode_merchantEntityRef: {
          organizationId,
          environment,
          providerCode,
          merchantEntityRef,
        },
      },
    });

    // Run adapter validation BEFORE storing secrets (blocks forbidden password/OTP fields immediately)
    let verification;
    try {
      verification = await adapter.verifyConnection({
        connectionId: existing?.id ?? 'new',
        organizationId,
        environment,
        providerCode,
        connectionVersion: (existing?.version ?? 0) + 1,
        merchantEntityRef,
        providerAccountRef: existing?.providerAccountRef ?? null,
        config,
        credentials,
      });
    } catch (err) {
      if (err instanceof ProviderAdapterError) {
        throw new BadRequestException(err.message);
      }
      throw err;
    }

    // Open orders are checked with these credentials; another account would never find them
    if (
      existing?.lastVerifiedAt &&
      existing.providerAccountRef &&
      verification.providerAccountRef &&
      existing.providerAccountRef !== verification.providerAccountRef
    ) {
      throw new BadRequestException(
        'This connection belongs to another provider account. Use a new Merchant Entity / Branch Ref for the new account.',
      );
    }

    const initialStatus = verification.lifecycleStatus as ProviderConnectionStatus;
    const connection = existing
      ? await this.prisma.providerConnection.update({
          where: { id: existing.id },
          data: {
            displayLabel,
            businessUnit,
            priority,
            callbackRegistered,
            configJson: config as Prisma.InputJsonValue,
            providerConfigNamespace: {
              providerCode,
              schemaVersion: 2,
              config,
            } as Prisma.InputJsonValue,
            status: initialStatus,
            verifiedIdentityMasked: verification.verifiedIdentityMasked ?? existing.verifiedIdentityMasked,
            providerAccountRef: verification.providerAccountRef ?? existing.providerAccountRef,
            lastVerifiedAt: verification.ok ? new Date() : existing.lastVerifiedAt,
            verificationBlockedReason: verification.ok ? null : verification.message,
            healthStatus: verification.ok
              ? 'HEALTHY'
              : verification.errorCategory === 'BLOCKED'
                ? 'BLOCKED'
                : 'UNHEALTHY',
            lastCheckedAt: new Date(),
            credentialsRevokedAt: null,
            deletedAt: null,
            version: { increment: 1 },
          },
        })
      : await this.prisma.providerConnection.create({
          data: {
            organizationId,
            environment,
            providerCode,
            merchantEntityRef,
            businessUnit,
            displayLabel,
            priority,
            callbackRegistered,
            configJson: config as Prisma.InputJsonValue,
            providerConfigNamespace: {
              providerCode,
              schemaVersion: 2,
              config,
            } as Prisma.InputJsonValue,
            credentialsEnc: 'vault-pending',
            status: initialStatus,
            verifiedIdentityMasked: verification.verifiedIdentityMasked ?? null,
            providerAccountRef: verification.providerAccountRef ?? null,
            lastVerifiedAt: verification.ok ? new Date() : null,
            verificationBlockedReason: verification.ok ? null : verification.message,
            healthStatus: verification.ok
              ? 'HEALTHY'
              : verification.errorCategory === 'BLOCKED'
                ? 'BLOCKED'
                : 'UNHEALTHY',
            lastCheckedAt: new Date(),
          },
        });

    const stored = await this.vault.storeSecret({
      organizationId,
      environment,
      ownerType: 'PROVIDER_CONNECTION',
      ownerId: connection.id,
      plaintext: JSON.stringify(credentials),
      actorUserId,
      actorScope: 'MERCHANT',
      ipAddress,
    });

    await this.prisma.providerConnection.update({
      where: { id: connection.id },
      data: {
        credentialsEnc: stored.ciphertextEnc,
        credentialKeyVersion: stored.keyVersion,
      },
    });

    if (verification.ok && isDefault) {
      await this.setDefaultConnection(organizationId, actorUserId, connection.id, ipAddress);
    } else if (verification.ok) {
      // If no default exists yet for this environment, make this the default
      const existingDefault = await this.prisma.providerConnection.findFirst({
        where: {
          organizationId,
          environment,
          isDefault: true,
          status: 'ACTIVE',
          deletedAt: null,
        },
      });
      if (!existingDefault) {
        await this.setDefaultConnection(organizationId, actorUserId, connection.id, ipAddress);
      }
    }

    await this.audit.record({
      organizationId,
      actorUserId,
      actorScope: 'MERCHANT',
      action: 'provider_connection.upserted',
      targetType: 'ProviderConnection',
      targetId: connection.id,
      metadata: {
        environment,
        providerCode,
        merchantEntityRef,
        lifecycleStatus: verification.lifecycleStatus,
        verified: verification.ok,
      },
      ipAddress,
    });

    return {
      id: connection.id,
      environment: connection.environment,
      providerCode: connection.providerCode,
      merchantEntityRef: connection.merchantEntityRef,
      displayLabel: connection.displayLabel,
      status: verification.lifecycleStatus,
      verifiedIdentityMasked: verification.verifiedIdentityMasked ?? null,
      healthStatus: verification.ok
        ? 'HEALTHY'
        : verification.errorCategory === 'BLOCKED'
          ? 'BLOCKED'
          : 'UNHEALTHY',
      errorCategory: verification.errorCategory ?? null,
      missingPrerequisites: verification.missingPrerequisites ?? [],
      verificationMessage: verification.message,
    };
  }

  async setDefaultConnection(
    organizationId: string,
    actorUserId: string,
    connectionId: string,
    ipAddress?: string,
  ) {
    const conn = await this.prisma.providerConnection.findFirst({
      where: { id: connectionId, organizationId, deletedAt: null },
    });
    if (!conn) throw new NotFoundException('Provider connection not found');
    if (conn.status !== 'ACTIVE') {
      throw new BadRequestException('Only an ACTIVE provider connection can be set as default');
    }

    await this.prisma.$transaction([
      this.prisma.providerConnection.updateMany({
        where: { organizationId, environment: conn.environment },
        data: { isDefault: false },
      }),
      this.prisma.providerConnection.update({
        where: { id: conn.id },
        data: { isDefault: true },
      }),
      this.prisma.routingPolicy.upsert({
        where: {
          organizationId_environment: {
            organizationId,
            environment: conn.environment,
          },
        },
        update: { primaryConnectionId: conn.id, isActive: true },
        create: {
          organizationId,
          environment: conn.environment,
          primaryConnectionId: conn.id,
          isActive: true,
        },
      }),
    ]);

    await this.audit.record({
      organizationId,
      actorUserId,
      actorScope: 'MERCHANT',
      action: 'provider_connection.default_changed',
      targetType: 'ProviderConnection',
      targetId: conn.id,
      metadata: { providerCode: conn.providerCode, environment: conn.environment },
      ipAddress,
    });

    return { defaultConnectionId: conn.id };
  }

  async rotateCredentials(
    organizationId: string,
    actorUserId: string,
    connectionId: string,
    body: unknown,
    ipAddress?: string,
  ) {
    const parsed = rotateCredentialsSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues[0]?.message ?? 'Invalid credentials');
    }
    const conn = await this.prisma.providerConnection.findFirst({
      where: { id: connectionId, organizationId, deletedAt: null },
    });
    if (!conn) throw new NotFoundException('Provider connection not found');

    const adapter = this.registry.getAdapter(conn.providerCode);
    let verification;
    try {
      verification = await adapter.verifyConnection({
        connectionId: conn.id,
        organizationId,
        environment: conn.environment,
        providerCode: conn.providerCode,
        connectionVersion: conn.version + 1,
        merchantEntityRef: conn.merchantEntityRef,
        providerAccountRef: conn.providerAccountRef,
        config: (conn.configJson as Record<string, unknown>) ?? {},
        credentials: parsed.data.credentials,
      });
    } catch (err) {
      if (err instanceof ProviderAdapterError) throw new BadRequestException(err.message);
      throw err;
    }

    const stored = await this.vault.storeSecret({
      organizationId,
      environment: conn.environment,
      ownerType: 'PROVIDER_CONNECTION',
      ownerId: conn.id,
      plaintext: JSON.stringify(parsed.data.credentials),
      actorUserId,
      actorScope: 'MERCHANT',
      ipAddress,
    });

    const updated = await this.prisma.providerConnection.update({
      where: { id: conn.id },
      data: {
        credentialsEnc: stored.ciphertextEnc,
        credentialKeyVersion: stored.keyVersion,
        credentialsRevokedAt: null,
        status: verification.lifecycleStatus as ProviderConnectionStatus,
        healthStatus: verification.ok ? 'HEALTHY' : 'UNHEALTHY',
        lastVerifiedAt: verification.ok ? new Date() : conn.lastVerifiedAt,
        lastCheckedAt: new Date(),
        verificationBlockedReason: verification.ok ? null : verification.message,
        version: { increment: 1 },
      },
    });

    return {
      id: updated.id,
      credentialKeyVersion: updated.credentialKeyVersion,
      status: updated.status,
      verificationMessage: verification.message,
    };
  }

  async lifecycleTransition(
    organizationId: string,
    actorUserId: string,
    connectionId: string,
    body: unknown,
    ipAddress?: string,
  ) {
    const parsed = lifecycleActionSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException('Invalid lifecycle action');
    }
    const conn = await this.prisma.providerConnection.findFirst({
      where: { id: connectionId, organizationId, deletedAt: null },
    });
    if (!conn) throw new NotFoundException('Provider connection not found');

    if (parsed.data.action === 'set_default') {
      return this.setDefaultConnection(organizationId, actorUserId, connectionId, ipAddress);
    }

    if (parsed.data.action === 'suspend') {
      await this.prisma.providerConnection.update({
        where: { id: conn.id },
        data: { status: 'SUSPENDED', isDefault: false, version: { increment: 1 } },
      });
      await this.audit.record({
        organizationId,
        actorUserId,
        actorScope: 'MERCHANT',
        action: 'provider_connection.suspended',
        targetType: 'ProviderConnection',
        targetId: conn.id,
        ipAddress,
      });
      return { id: conn.id, status: 'SUSPENDED' };
    }

    if (parsed.data.action === 'disconnect') {
      await this.vault.revokeSecret({
        organizationId,
        ownerType: 'PROVIDER_CONNECTION',
        ownerId: conn.id,
        actorUserId,
        actorScope: 'MERCHANT',
        ipAddress,
      });
      await this.prisma.providerConnection.update({
        where: { id: conn.id },
        data: {
          status: 'DISCONNECTED',
          isDefault: false,
          credentialsRevokedAt: new Date(),
          verificationBlockedReason: 'Provider disconnected and credentials revoked',
          healthStatus: 'UNHEALTHY',
          version: { increment: 1 },
        },
      });
      await this.audit.record({
        organizationId,
        actorUserId,
        actorScope: 'MERCHANT',
        action: 'provider_connection.disconnected',
        targetType: 'ProviderConnection',
        targetId: conn.id,
        ipAddress,
      });
      return { id: conn.id, status: 'DISCONNECTED' };
    }

    // Reconnect: re-verify with newly supplied credentials (required if revoked)
    if (parsed.data.credentials) {
      return this.rotateCredentials(
        organizationId,
        actorUserId,
        connectionId,
        { credentials: parsed.data.credentials },
        ipAddress,
      );
    }

    if (conn.credentialsRevokedAt) {
      throw new BadRequestException(
        'Credentials were revoked on disconnect; supply authorized credentials to reconnect',
      );
    }

    const ctx = await this.buildConnectionContext(conn, 'reconnect');
    const adapter = this.registry.getAdapter(conn.providerCode);
    const verification = await adapter.verifyConnection(ctx);
    const updated = await this.prisma.providerConnection.update({
      where: { id: conn.id },
      data: {
        status: verification.lifecycleStatus as ProviderConnectionStatus,
        healthStatus: verification.ok ? 'HEALTHY' : 'UNHEALTHY',
        lastVerifiedAt: verification.ok ? new Date() : conn.lastVerifiedAt,
        lastCheckedAt: new Date(),
        verificationBlockedReason: verification.ok ? null : verification.message,
        version: { increment: 1 },
      },
    });
    return {
      id: updated.id,
      status: updated.status,
      verificationMessage: verification.message,
    };
  }

  async checkHealth(organizationId: string, connectionId: string) {
    const conn = await this.prisma.providerConnection.findFirst({
      where: { id: connectionId, organizationId, deletedAt: null },
    });
    if (!conn) {
      throw new NotFoundException('Provider connection not found');
    }
    if (conn.credentialsRevokedAt || conn.status === 'DISCONNECTED') {
      return {
        healthy: false,
        status: 'BLOCKED',
        latencyMs: 0,
        message: 'Connection is disconnected or credentials were revoked',
      };
    }

    const adapter = this.registry.getAdapter(conn.providerCode);
    const ctx = await this.buildConnectionContext(conn, 'health_check');
    const result = await adapter.healthCheck(ctx);
    await this.prisma.providerConnection.update({
      where: { id: conn.id },
      data: {
        healthStatus: result.status,
        lastCheckedAt: new Date(),
      },
    });
    return result;
  }

  async disableConnection(
    organizationId: string,
    actorUserId: string,
    connectionId: string,
    ipAddress?: string,
  ) {
    await this.lifecycleTransition(
      organizationId,
      actorUserId,
      connectionId,
      { action: 'disconnect' },
      ipAddress,
    );
    return { disabled: true };
  }
}

@Controller('api/v1/providers')
@UseGuards(MerchantAuthGuard, PermissionsGuard)
export class ProvidersController {
  constructor(private readonly providers: ProvidersService) {}

  @Get('catalog')
  @RequirePermissions(PERMISSIONS.PROVIDERS_READ)
  async getCatalog() {
    const catalog = await this.providers.listCatalog();
    return { catalog };
  }

  @Get('connections')
  @RequirePermissions(PERMISSIONS.PROVIDERS_READ)
  async getConnections(@Req() req: RequestWithAuth) {
    const connections = await this.providers.listMerchantConnections(
      req.merchantAuth!.organizationId,
    );
    return { connections };
  }

  @Post('connections')
  @RequirePermissions(PERMISSIONS.PROVIDERS_MANAGE)
  async upsertConnection(@Req() req: RequestWithAuth, @Body() body: unknown) {
    const connection = await this.providers.upsertConnection(
      req.merchantAuth!.organizationId,
      req.merchantAuth!.userId,
      body,
      req.ip,
    );
    return { connection };
  }

  @Post('connections/:id/rotate-credentials')
  @RequirePermissions(PERMISSIONS.PROVIDERS_MANAGE)
  async rotateCredentials(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.providers.rotateCredentials(
      req.merchantAuth!.organizationId,
      req.merchantAuth!.userId,
      id,
      body,
      req.ip,
    );
  }

  @Patch('connections/:id/lifecycle')
  @RequirePermissions(PERMISSIONS.PROVIDERS_MANAGE)
  async lifecycle(
    @Req() req: RequestWithAuth,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.providers.lifecycleTransition(
      req.merchantAuth!.organizationId,
      req.merchantAuth!.userId,
      id,
      body,
      req.ip,
    );
  }

  @Post('connections/:id/health')
  @RequirePermissions(PERMISSIONS.PROVIDERS_READ)
  async checkHealth(@Req() req: RequestWithAuth, @Param('id') id: string) {
    return this.providers.checkHealth(req.merchantAuth!.organizationId, id);
  }

  @Delete('connections/:id')
  @RequirePermissions(PERMISSIONS.PROVIDERS_MANAGE)
  async disable(@Req() req: RequestWithAuth, @Param('id') id: string) {
    return this.providers.disableConnection(
      req.merchantAuth!.organizationId,
      req.merchantAuth!.userId,
      id,
      req.ip,
    );
  }
}

@Global()
@Module({
  controllers: [ProvidersController],
  providers: [ProviderRegistry, ProvidersService],
  exports: [ProviderRegistry, ProvidersService],
})
export class ProvidersModule {}
