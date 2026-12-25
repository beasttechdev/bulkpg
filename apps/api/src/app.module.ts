import { Module } from '@nestjs/common';
import { PrismaModule } from './prisma/prisma.module';
import { AuditModule } from './audit/audit.module';
import { QueueModule } from './queue/queue.module';
import { RateLimitModule } from './rate-limit/rate-limit.module';
import { RbacModule } from './rbac/rbac.module';
import { VaultModule } from './vault/vault.module';
import { AuthModule } from './auth/auth.module';
import { OrganizationsModule } from './organizations/organizations.module';
import { PlansModule } from './plans/plans.module';
import { ApiKeysModule } from './api-keys/api-keys.module';
import { ProvidersModule } from './providers/providers.module';
import { RoutingModule } from './routing/routing.module';
import { WebhooksModule } from './webhooks/webhooks.module';
import { OrdersModule } from './orders/orders.module';
import { ReconciliationModule } from './reconciliation/reconciliation.module';
import { PayinPublicApiModule } from './payin/payin.module';
import { CheckoutModule } from './checkout/checkout.module';
import { AdminModule } from './admin/admin.module';
import { DocsModule } from './docs/docs.module';

@Module({
  imports: [
    PrismaModule,
    AuditModule,
    QueueModule,
    RateLimitModule,
    RbacModule,
    VaultModule,
    PlansModule,
    ApiKeysModule,
    ProvidersModule,
    RoutingModule,
    WebhooksModule,
    OrdersModule,
    ReconciliationModule,
    AuthModule,
    OrganizationsModule,
    PayinPublicApiModule,
    CheckoutModule,
    AdminModule,
    DocsModule,
  ],
})
export class AppModule {}
