import { Global, Injectable, Module } from '@nestjs/common';
import type { Environment } from '@payorch/db';
import { decryptScopedSecret, encryptScopedSecret } from '@payorch/db';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.module';

export type VaultOwnerType = 'PROVIDER_CONNECTION' | 'WEBHOOK_ENDPOINT';

@Injectable()
export class SecretVaultService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async storeSecret(input: {
    organizationId: string;
    environment: Environment;
    ownerType: VaultOwnerType;
    ownerId: string;
    plaintext: string;
    actorUserId?: string | null;
    actorScope?: 'MERCHANT' | 'PLATFORM_ADMIN' | 'SYSTEM';
    ipAddress?: string | null;
  }): Promise<{ keyVersion: number; ciphertextEnc: string }> {
    const existing = await this.prisma.secretVaultEntry.findUnique({
      where: {
        organizationId_ownerType_ownerId: {
          organizationId: input.organizationId,
          ownerType: input.ownerType,
          ownerId: input.ownerId,
        },
      },
    });

    const keyVersion = existing ? existing.keyVersion + 1 : 1;
    const ciphertextEnc = encryptScopedSecret(
      input.plaintext,
      input.environment,
      keyVersion,
    );

    await this.prisma.secretVaultEntry.upsert({
      where: {
        organizationId_ownerType_ownerId: {
          organizationId: input.organizationId,
          ownerType: input.ownerType,
          ownerId: input.ownerId,
        },
      },
      update: {
        environment: input.environment,
        keyVersion,
        ciphertextEnc,
        rotatedAt: new Date(),
        revokedAt: null,
      },
      create: {
        organizationId: input.organizationId,
        environment: input.environment,
        ownerType: input.ownerType,
        ownerId: input.ownerId,
        keyVersion,
        ciphertextEnc,
      },
    });

    await this.audit.record({
      organizationId: input.organizationId,
      actorUserId: input.actorUserId ?? null,
      actorScope: input.actorScope ?? 'SYSTEM',
      action: existing ? 'vault.secret_rotated' : 'vault.secret_stored',
      targetType: input.ownerType,
      targetId: input.ownerId,
      metadata: {
        environment: input.environment,
        keyVersion,
      },
      ipAddress: input.ipAddress ?? null,
    });

    return { keyVersion, ciphertextEnc };
  }

  async readSecret(input: {
    organizationId: string;
    environment: Environment;
    ownerType: VaultOwnerType;
    ownerId: string;
    fallbackCiphertext?: string;
    reason: string;
  }): Promise<{ plaintext: string; keyVersion: number } | null> {
    const entry = await this.prisma.secretVaultEntry.findUnique({
      where: {
        organizationId_ownerType_ownerId: {
          organizationId: input.organizationId,
          ownerType: input.ownerType,
          ownerId: input.ownerId,
        },
      },
    });

    if (entry?.revokedAt) {
      return null;
    }

    const ciphertext = entry?.ciphertextEnc ?? input.fallbackCiphertext;
    if (!ciphertext) return null;

    const plaintext = decryptScopedSecret(ciphertext, input.environment);

    await this.audit.record({
      organizationId: input.organizationId,
      actorScope: 'SYSTEM',
      action: 'vault.secret_accessed',
      targetType: input.ownerType,
      targetId: input.ownerId,
      metadata: {
        environment: input.environment,
        keyVersion: entry?.keyVersion ?? 1,
        reason: input.reason,
      },
    });

    return { plaintext, keyVersion: entry?.keyVersion ?? 1 };
  }

  async revokeSecret(input: {
    organizationId: string;
    ownerType: VaultOwnerType;
    ownerId: string;
    actorUserId?: string | null;
    actorScope?: 'MERCHANT' | 'PLATFORM_ADMIN' | 'SYSTEM';
    ipAddress?: string | null;
  }): Promise<void> {
    await this.prisma.secretVaultEntry.updateMany({
      where: {
        organizationId: input.organizationId,
        ownerType: input.ownerType,
        ownerId: input.ownerId,
      },
      data: {
        revokedAt: new Date(),
      },
    });

    await this.audit.record({
      organizationId: input.organizationId,
      actorUserId: input.actorUserId ?? null,
      actorScope: input.actorScope ?? 'SYSTEM',
      action: 'vault.secret_revoked',
      targetType: input.ownerType,
      targetId: input.ownerId,
      ipAddress: input.ipAddress ?? null,
    });
  }
}

@Global()
@Module({
  providers: [SecretVaultService],
  exports: [SecretVaultService],
})
export class VaultModule {}
