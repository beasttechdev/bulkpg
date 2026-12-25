import { Global, Injectable, Module } from '@nestjs/common';
import type { Environment, Prisma } from '@payorch/db';
import { PrismaService } from '../prisma/prisma.module';
import { ProviderRegistry } from '../providers/providers.module';

export interface SelectedRouteResult {
  connection: {
    id: string;
    organizationId: string;
    environment: Environment;
    providerCode: string;
    merchantEntityRef: string;
    providerAccountRef: string | null;
    version: number;
    configJson: Prisma.JsonValue;
    credentialsEnc: string;
    credentialsRevokedAt: Date | null;
    isDefault: boolean;
    priority: number;
  };
  reason: string;
  candidates: Array<{
    connectionId: string;
    providerCode: string;
    priority: number;
    isDefault: boolean;
    eligible: boolean;
    skipReason?: string;
  }>;
}

@Injectable()
export class RoutingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: ProviderRegistry,
  ) {}

  /**
   * Deterministic server-controlled provider routing.
   * - Strictly scoped to (organizationId, environment).
   * - Filters active, non-revoked, non-unhealthy connections whose catalog and adapter support the environment + hostedCheckout.
   * - Selects explicit default connection first, else lowest priority then oldest createdAt.
   */
  async selectRoute(
    organizationId: string,
    environment: Environment,
  ): Promise<SelectedRouteResult | null> {
    const allConnections = await this.prisma.providerConnection.findMany({
      where: {
        organizationId,
        environment,
        deletedAt: null,
      },
      include: { providerCatalog: true },
      orderBy: [{ isDefault: 'desc' }, { priority: 'asc' }, { createdAt: 'asc' }],
    });

    const policy = await this.prisma.routingPolicy.findUnique({
      where: { organizationId_environment: { organizationId, environment } },
    });

    const candidates: SelectedRouteResult['candidates'] = [];
    const eligible: typeof allConnections = [];

    for (const conn of allConnections) {
      if (conn.status !== 'ACTIVE') {
        candidates.push({
          connectionId: conn.id,
          providerCode: conn.providerCode,
          priority: conn.priority,
          isDefault: conn.isDefault,
          eligible: false,
          skipReason: `status=${conn.status}`,
        });
        continue;
      }
      if (conn.credentialsRevokedAt) {
        candidates.push({
          connectionId: conn.id,
          providerCode: conn.providerCode,
          priority: conn.priority,
          isDefault: conn.isDefault,
          eligible: false,
          skipReason: 'credentials_revoked',
        });
        continue;
      }
      if (conn.healthStatus === 'UNHEALTHY' || conn.healthStatus === 'BLOCKED') {
        candidates.push({
          connectionId: conn.id,
          providerCode: conn.providerCode,
          priority: conn.priority,
          isDefault: conn.isDefault,
          eligible: false,
          skipReason: `health=${conn.healthStatus}`,
        });
        continue;
      }
      if (!conn.providerCatalog.isGloballyEnabled || conn.providerCatalog.operationalStatus === 'BLOCKED_PREREQUISITES') {
        candidates.push({
          connectionId: conn.id,
          providerCode: conn.providerCode,
          priority: conn.priority,
          isDefault: conn.isDefault,
          eligible: false,
          skipReason: 'catalog_unavailable',
        });
        continue;
      }
      if (environment === 'LIVE' && !conn.providerCatalog.supportsLive) {
        candidates.push({
          connectionId: conn.id,
          providerCode: conn.providerCode,
          priority: conn.priority,
          isDefault: conn.isDefault,
          eligible: false,
          skipReason: 'live_not_supported',
        });
        continue;
      }
      if (environment === 'SANDBOX' && !conn.providerCatalog.supportsSandbox) {
        candidates.push({
          connectionId: conn.id,
          providerCode: conn.providerCode,
          priority: conn.priority,
          isDefault: conn.isDefault,
          eligible: false,
          skipReason: 'sandbox_not_supported',
        });
        continue;
      }

      let adapterCapable = false;
      try {
        const adapter = this.registry.getAdapter(conn.providerCode);
        adapterCapable = adapter.capabilities.supportsCheckout;
      } catch {
        adapterCapable = false;
      }
      if (!adapterCapable) {
        candidates.push({
          connectionId: conn.id,
          providerCode: conn.providerCode,
          priority: conn.priority,
          isDefault: conn.isDefault,
          eligible: false,
          skipReason: 'checkout_capability_unavailable',
        });
        continue;
      }

      candidates.push({
        connectionId: conn.id,
        providerCode: conn.providerCode,
        priority: conn.priority,
        isDefault: conn.isDefault,
        eligible: true,
      });
      eligible.push(conn);
    }

    if (eligible.length === 0) {
      return null;
    }

    // Prefer explicit isDefault, then active RoutingPolicy.primaryConnectionId, then deterministic priority order
    const byDefault = eligible.find((c) => c.isDefault);
    const byPolicy =
      !byDefault && policy?.isActive
        ? eligible.find((c) => c.id === policy.primaryConnectionId)
        : undefined;
    const selected = byDefault ?? byPolicy ?? eligible[0]!;

    const reason = byDefault
      ? 'Selected merchant default authorized connection'
      : byPolicy
        ? 'Selected primary connection from routing policy'
        : 'Selected highest-priority healthy authorized connection';

    return {
      connection: selected,
      reason,
      candidates,
    };
  }
}

@Global()
@Module({
  providers: [RoutingService],
  exports: [RoutingService],
})
export class RoutingModule {}
