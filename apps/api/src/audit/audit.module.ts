import { Global, Injectable, Module } from '@nestjs/common';
import type { Prisma } from '@payorch/db';
import { PrismaService } from '../prisma/prisma.module';
import { redactSensitiveMetadata } from '../common/crypto';

export interface AuditRecordInput {
  organizationId?: string | null;
  actorUserId?: string | null;
  actorScope: 'MERCHANT' | 'PLATFORM_ADMIN' | 'API_KEY' | 'SYSTEM';
  action: string;
  targetType: string;
  targetId?: string | null;
  metadata?: Record<string, unknown>;
  ipAddress?: string | null;
}

@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async record(input: AuditRecordInput): Promise<void> {
    const safeMetadata = redactSensitiveMetadata(input.metadata ?? {});
    await this.prisma.auditEvent.create({
      data: {
        organizationId: input.organizationId ?? null,
        actorUserId: input.actorUserId ?? null,
        actorScope: input.actorScope,
        action: input.action,
        targetType: input.targetType,
        targetId: input.targetId ?? null,
        metadataJson: safeMetadata as Prisma.InputJsonValue,
        ipAddress: input.ipAddress ?? null,
      },
    });
  }
}

@Global()
@Module({
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
