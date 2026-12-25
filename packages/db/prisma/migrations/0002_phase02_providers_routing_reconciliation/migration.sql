-- Phase 02 incremental migration:
-- Multi-connection provider lifecycle, per-environment secret vault, immutable routing decisions,
-- reliable webhook delivery metadata, bounded polling columns, and reconciliation notes.

-- 1. Expand ProviderConnectionStatus enum additively
ALTER TYPE "ProviderConnectionStatus" ADD VALUE IF NOT EXISTS 'DRAFT';
ALTER TYPE "ProviderConnectionStatus" ADD VALUE IF NOT EXISTS 'AWAITING_AUTHORIZATION';
ALTER TYPE "ProviderConnectionStatus" ADD VALUE IF NOT EXISTS 'VERIFYING';
ALTER TYPE "ProviderConnectionStatus" ADD VALUE IF NOT EXISTS 'ACTION_REQUIRED';
ALTER TYPE "ProviderConnectionStatus" ADD VALUE IF NOT EXISTS 'DISCONNECTED';
ALTER TYPE "ProviderConnectionStatus" ADD VALUE IF NOT EXISTS 'SUSPENDED';

-- 2. Enhance ProviderCatalog
ALTER TABLE "ProviderCatalog"
  ADD COLUMN "integrationType" TEXT NOT NULL DEFAULT 'MOCK',
  ADD COLUMN "operationalStatus" TEXT NOT NULL DEFAULT 'AVAILABLE',
  ADD COLUMN "prerequisitesJson" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "docsUrl" TEXT;

-- 3. Enhance ProviderConnection for multi-connection / entity / vault / lifecycle tracking
DROP INDEX IF EXISTS "ProviderConnection_organizationId_environment_providerCode_key";

ALTER TABLE "ProviderConnection"
  ADD COLUMN "merchantEntityRef" TEXT NOT NULL DEFAULT 'default',
  ADD COLUMN "businessUnit" TEXT NOT NULL DEFAULT 'default',
  ADD COLUMN "isDefault" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "priority" INTEGER NOT NULL DEFAULT 100,
  ADD COLUMN "providerConfigNamespace" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "credentialKeyVersion" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "credentialsRevokedAt" TIMESTAMP(3),
  ADD COLUMN "verifiedIdentityMasked" TEXT,
  ADD COLUMN "providerAccountRef" TEXT,
  ADD COLUMN "lastVerifiedAt" TIMESTAMP(3),
  ADD COLUMN "verificationBlockedReason" TEXT,
  ADD COLUMN "callbackRegistered" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX "ProviderConnection_organizationId_environment_providerCode__key"
  ON "ProviderConnection"("organizationId", "environment", "providerCode", "merchantEntityRef");

-- 4. Credential Vault (per-environment HKDF-derived envelope encrypted secrets)
CREATE TABLE "SecretVaultEntry" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "environment" "Environment" NOT NULL,
  "ownerType" TEXT NOT NULL,
  "ownerId" TEXT NOT NULL,
  "keyVersion" INTEGER NOT NULL DEFAULT 1,
  "ciphertextEnc" TEXT NOT NULL,
  "rotatedAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SecretVaultEntry_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SecretVaultEntry_organizationId_ownerType_ownerId_key"
  ON "SecretVaultEntry"("organizationId", "ownerType", "ownerId");
CREATE INDEX "SecretVaultEntry_organizationId_environment_ownerType_idx"
  ON "SecretVaultEntry"("organizationId", "environment", "ownerType");

ALTER TABLE "SecretVaultEntry"
  ADD CONSTRAINT "SecretVaultEntry_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 5. Immutable RoutingDecision
CREATE TABLE "RoutingDecision" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "paymentOrderId" TEXT NOT NULL,
  "environment" "Environment" NOT NULL,
  "selectedConnectionId" TEXT NOT NULL,
  "providerCode" TEXT NOT NULL,
  "connectionVersion" INTEGER NOT NULL,
  "policyVersion" INTEGER NOT NULL DEFAULT 1,
  "reason" TEXT NOT NULL,
  "candidatesJson" JSONB NOT NULL DEFAULT '[]',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RoutingDecision_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "RoutingDecision_paymentOrderId_key" ON "RoutingDecision"("paymentOrderId");
CREATE UNIQUE INDEX "RoutingDecision_organizationId_paymentOrderId_key" ON "RoutingDecision"("organizationId", "paymentOrderId");
CREATE INDEX "RoutingDecision_organizationId_environment_createdAt_idx"
  ON "RoutingDecision"("organizationId", "environment", "createdAt");

ALTER TABLE "RoutingDecision"
  ADD CONSTRAINT "RoutingDecision_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "RoutingDecision"
  ADD CONSTRAINT "RoutingDecision_organizationId_paymentOrderId_fkey"
  FOREIGN KEY ("organizationId", "paymentOrderId") REFERENCES "PaymentOrder"("organizationId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "RoutingDecision"
  ADD CONSTRAINT "RoutingDecision_organizationId_selectedConnectionId_fkey"
  FOREIGN KEY ("organizationId", "selectedConnectionId") REFERENCES "ProviderConnection"("organizationId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 6. Enhance PaymentOrder for branch filtering & bounded jittered polling
ALTER TABLE "PaymentOrder"
  ADD COLUMN "branchCode" TEXT NOT NULL DEFAULT 'default',
  ADD COLUMN "lastPolledAt" TIMESTAMP(3),
  ADD COLUMN "pollCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "nextPollAt" TIMESTAMP(3);

CREATE INDEX "PaymentOrder_nextPollAt_internalStatus_idx"
  ON "PaymentOrder"("nextPollAt", "internalStatus");

-- 7. Enhance WebhookEndpoint & WebhookDeliveryAttempt for circuit breaker, dedupe & DLQ
ALTER TABLE "WebhookEndpoint"
  ADD COLUMN "verifiedAt" TIMESTAMP(3),
  ADD COLUMN "circuitState" TEXT NOT NULL DEFAULT 'CLOSED',
  ADD COLUMN "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "circuitOpenUntil" TIMESTAMP(3);

ALTER TABLE "WebhookDeliveryAttempt"
  ADD COLUMN "dedupeKey" TEXT,
  ADD COLUMN "latencyMs" INTEGER,
  ADD COLUMN "errorCategory" TEXT,
  ADD COLUMN "deadLetteredAt" TIMESTAMP(3),
  ADD COLUMN "isTestEvent" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX "WebhookDeliveryAttempt_dedupeKey_key" ON "WebhookDeliveryAttempt"("dedupeKey");
CREATE INDEX "WebhookDeliveryAttempt_status_nextRetryAt_idx"
  ON "WebhookDeliveryAttempt"("status", "nextRetryAt");

-- 8. Enhance ReconciliationIssue & add ReconciliationNote
ALTER TABLE "ReconciliationIssue"
  ADD COLUMN "category" TEXT NOT NULL DEFAULT 'GENERAL',
  ADD COLUMN "assignedToUserId" TEXT,
  ADD COLUMN "reverificationRequestedAt" TIMESTAMP(3);

CREATE INDEX "ReconciliationIssue_status_createdAt_idx"
  ON "ReconciliationIssue"("status", "createdAt");

CREATE TABLE "ReconciliationNote" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "issueId" TEXT NOT NULL,
  "authorUserId" TEXT NOT NULL,
  "authorScope" TEXT NOT NULL,
  "note" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ReconciliationNote_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ReconciliationNote_issueId_createdAt_idx"
  ON "ReconciliationNote"("issueId", "createdAt");

ALTER TABLE "ReconciliationNote"
  ADD CONSTRAINT "ReconciliationNote_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ReconciliationNote"
  ADD CONSTRAINT "ReconciliationNote_issueId_fkey"
  FOREIGN KEY ("issueId") REFERENCES "ReconciliationIssue"("id") ON DELETE CASCADE ON UPDATE CASCADE;
