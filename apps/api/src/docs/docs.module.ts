import { Controller, Get, Header, HttpStatus, Module, Res } from '@nestjs/common';
import type { Response } from 'express';
import { buildOpenApiDocument } from '@payorch/contracts';
import { loadAndValidateEnv } from '../config/env';
import { PrismaService } from '../prisma/prisma.module';
import { QueueService } from '../queue/queue.module';

@Controller('api')
export class DocsController {
  private readonly env = loadAndValidateEnv();

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
  ) {}

  @Get('health')
  health() {
    return {
      status: 'ok',
      service: 'payorch-api',
      brandName: this.env.APP_BRAND_NAME,
      environment: this.env.NODE_ENV,
      mockProviderEnabled: this.env.NODE_ENV !== 'production' && this.env.ALLOW_MOCK_PROVIDER,
      timestamp: new Date().toISOString(),
    };
  }

  @Get('ready')
  async ready(@Res() res: Response) {
    let dbHealthy = false;
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      dbHealthy = true;
    } catch {
      dbHealthy = false;
    }
    const queueHealth = await this.queue.isHealthy();
    const overall = dbHealthy && queueHealth.healthy;

    res.status(overall ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE).json({
      status: overall ? 'ready' : 'degraded',
      checks: {
        database: { healthy: dbHealthy },
        queue: queueHealth,
      },
      timestamp: new Date().toISOString(),
    });
  }

  @Get('metrics')
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  async metrics(): Promise<string> {
    const [
      ordersByStatus,
      openRecon,
      failedWebhooks,
      dlqWebhooks,
      activeOrgs,
      queueHealth,
    ] = await Promise.all([
      this.prisma.paymentOrder.groupBy({
        by: ['internalStatus'],
        _count: { _all: true },
      }),
      this.prisma.reconciliationIssue.count({
        where: { status: { in: ['OPEN', 'INVESTIGATING'] } },
      }),
      this.prisma.webhookDeliveryAttempt.count({
        where: { status: 'FAILED' },
      }),
      this.prisma.webhookDeliveryAttempt.count({
        where: { deadLetteredAt: { not: null } },
      }),
      this.prisma.organization.count({
        where: { status: 'ACTIVE', deletedAt: null },
      }),
      this.queue.isHealthy(),
    ]);

    const lines = [
      '# HELP payorch_organizations_active Active tenant organizations',
      '# TYPE payorch_organizations_active gauge',
      `payorch_organizations_active ${activeOrgs}`,
      '# HELP payorch_orders_total Total payment orders by internal status',
      '# TYPE payorch_orders_total gauge',
      ...ordersByStatus.map(
        (row) => `payorch_orders_total{status="${row.internalStatus}"} ${row._count._all}`,
      ),
      '# HELP payorch_reconciliation_open Open or investigating reconciliation issues',
      '# TYPE payorch_reconciliation_open gauge',
      `payorch_reconciliation_open ${openRecon}`,
      '# HELP payorch_webhooks_failed_total Failed outbound webhook delivery attempts',
      '# TYPE payorch_webhooks_failed_total gauge',
      `payorch_webhooks_failed_total ${failedWebhooks}`,
      '# HELP payorch_webhooks_dlq_total Dead-lettered outbound webhook delivery attempts',
      '# TYPE payorch_webhooks_dlq_total gauge',
      `payorch_webhooks_dlq_total ${dlqWebhooks}`,
      '# HELP payorch_queue_healthy Queue backend health (1=healthy, 0=unhealthy)',
      '# TYPE payorch_queue_healthy gauge',
      `payorch_queue_healthy{driver="${queueHealth.driver}"} ${queueHealth.healthy ? 1 : 0}`,
      '',
    ];

    return lines.join('\n');
  }

  @Get('docs/openapi.json')
  openApiJson() {
    return buildOpenApiDocument({
      baseUrl: this.env.APP_BASE_URL,
      brandName: this.env.APP_BRAND_NAME,
    });
  }
}

@Module({
  controllers: [DocsController],
})
export class DocsModule {}
