import { PrismaClient } from '@prisma/client';
import { computeOrderFingerprint, maskMobile } from '@payorch/contracts';
import { encryptScopedSecret, encryptString, hashPassword, sha256Hex } from './crypto';

export const SEED_FIXTURES = {
  superAdminEmail: 'admin@payorch.local',
  superAdminPassword: 'AdminPass123!',
  acmeOwnerEmail: 'owner@acme.local',
  acmeDevEmail: 'dev@acme.local',
  acmeViewerEmail: 'viewer@acme.local',
  acmeFinanceEmail: 'finance@acme.local',
  betaOwnerEmail: 'owner@beta.local',
  merchantPassword: 'MerchantPass123!',
  acmeSandboxApiKey: 'tok_test_acme_seed_key_0001_sandbox',
  betaSandboxApiKey: 'tok_test_beta_seed_key_0001_sandbox',
  acmeWebhookSecret: 'whsec_acme_sandbox_seed_secret_0001',
  betaWebhookSecret: 'whsec_beta_sandbox_seed_secret_0001',
  acmeSuccessOrderId: 'SEED_ACME_SUCCESS_001',
  acmePendingOrderId: 'SEED_ACME_PENDING_001',
  acmeFailedOrderId: 'SEED_ACME_FAILED_001',
  betaExpiredOrderId: 'SEED_BETA_ORDER_001',
  acmePendingCheckoutToken: 'seed_acme_pending_checkout_token_00000001',
} as const;

export async function seedDatabase(client: PrismaClient): Promise<void> {
  const now = new Date();
  const in30Days = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  const ago5Days = new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000);
  const ago35Days = new Date(now.getTime() - 35 * 24 * 60 * 60 * 1000);

  const starterPlan = await client.plan.upsert({
    where: { code: 'starter-sandbox' },
    update: {},
    create: {
      code: 'starter-sandbox',
      name: 'Starter Sandbox',
      description: 'Sandbox testing plan with generous monthly order quota.',
      pricePaise: 0n,
      intervalDays: 30,
      monthlyOrderLimit: 500,
      rateLimitPerMinute: 60,
      liveAccessEnabled: false,
      featuresJson: { sandbox: true, webhooks: true, csvExport: true },
    },
  });

  const growthPlan = await client.plan.upsert({
    where: { code: 'growth' },
    update: {},
    create: {
      code: 'growth',
      name: 'Growth',
      description: 'Production-eligible orchestration plan (requires live provider approval).',
      pricePaise: 299900n,
      intervalDays: 30,
      monthlyOrderLimit: 10000,
      rateLimitPerMinute: 300,
      liveAccessEnabled: true,
      featuresJson: { sandbox: true, live: true, webhooks: true, csvExport: true, multiMember: true },
    },
  });

  // 2. Provider Catalog (Primary Sandbox Mock, Secondary Sandbox Mock, Paytm Authorized Slot)
  await client.providerCatalog.upsert({
    where: { code: 'mock' },
    update: {
      integrationType: 'MOCK',
      operationalStatus: 'AVAILABLE',
      prerequisitesJson: ['Sandbox environment enabled', 'Mock callback signing secret (min 8 chars)'],
    },
    create: {
      code: 'mock',
      displayName: 'Deterministic Sandbox Mock Provider',
      description:
        'Built-in sandbox simulator for deterministic success, failure, pending, timeout, duplicate callback, invalid signature, and mismatch testing. Disabled in production.',
      integrationType: 'MOCK',
      operationalStatus: 'AVAILABLE',
      prerequisitesJson: ['Sandbox environment enabled', 'Mock callback signing secret (min 8 chars)'],
      isGloballyEnabled: true,
      supportsSandbox: true,
      supportsLive: false,
      capabilitiesJson: {
        supportsCheckout: true,
        eligiblePaymentMethods: ['MOCK_UPI', 'MOCK_QR'],
        supportsStatusLookup: true,
        supportsWebhooks: true,
        supportsDynamicQr: false,
        supportsRefunds: false,
        supportsSettlements: false,
        supportsReporting: false,
        supportsAccountHealth: true,
        supportsSandbox: true,
        supportsLive: false,
      },
    },
  });

  await client.providerCatalog.upsert({
    where: { code: 'mock_secondary' },
    update: {
      integrationType: 'MOCK',
      operationalStatus: 'AVAILABLE',
      prerequisitesJson: ['Sandbox environment enabled', 'Secondary mock signing secret (min 8 chars)'],
    },
    create: {
      code: 'mock_secondary',
      displayName: 'Secondary Sandbox Mock Provider',
      description:
        'Second independent sandbox provider adapter proving multi-provider registry extensibility and routing without altering the legacy PayIN API contract.',
      integrationType: 'MOCK',
      operationalStatus: 'AVAILABLE',
      prerequisitesJson: ['Sandbox environment enabled', 'Secondary mock signing secret (min 8 chars)'],
      isGloballyEnabled: true,
      supportsSandbox: true,
      supportsLive: false,
      capabilitiesJson: {
        supportsCheckout: true,
        eligiblePaymentMethods: ['MOCK_UPI_ALT'],
        supportsStatusLookup: true,
        supportsWebhooks: true,
        supportsDynamicQr: false,
        supportsRefunds: false,
        supportsSettlements: false,
        supportsReporting: false,
        supportsAccountHealth: true,
        supportsSandbox: true,
        supportsLive: false,
      },
    },
  });

  await client.providerCatalog.upsert({
    where: { code: 'paytm' },
    update: {
      integrationType: 'OFFICIAL_API',
      operationalStatus: 'BLOCKED_PREREQUISITES',
    },
    create: {
      code: 'paytm',
      displayName: 'Paytm for Business (Authorized Integration)',
      description:
        'Official merchant/partner integration slot for Paytm. Never collects Paytm account passwords, login OTPs, or dashboard session cookies. Activation is BLOCKED until official Paytm Partner/Merchant API documentation and authorized test/live credentials are supplied.',
      integrationType: 'OFFICIAL_API',
      operationalStatus: 'BLOCKED_PREREQUISITES',
      prerequisitesJson: [
        'Official Paytm Partner / Merchant API specification supplied by owner',
        'Authorized merchant-scoped or delegated partner credentials (never login OTP/cookies)',
        'Verified provider-hosted checkout & official callback signature specification',
        'Provider-approved sandbox test credentials before live activation',
      ],
      isGloballyEnabled: true,
      supportsSandbox: false,
      supportsLive: false,
      capabilitiesJson: {
        supportsCheckout: false,
        eligiblePaymentMethods: [],
        supportsStatusLookup: false,
        supportsWebhooks: false,
        supportsDynamicQr: false,
        supportsRefunds: false,
        supportsSettlements: false,
        supportsReporting: false,
        supportsAccountHealth: false,
        supportsSandbox: false,
        supportsLive: false,
      },
    },
  });

  await client.user.upsert({
    where: { email: SEED_FIXTURES.superAdminEmail },
    update: {},
    create: {
      email: SEED_FIXTURES.superAdminEmail,
      fullName: 'Platform Super Admin',
      passwordHash: hashPassword(SEED_FIXTURES.superAdminPassword),
      emailVerifiedAt: now,
      isPlatformSuperAdmin: true,
      status: 'ACTIVE',
    },
  });

  const acmeOwner = await client.user.upsert({
    where: { email: SEED_FIXTURES.acmeOwnerEmail },
    update: {},
    create: {
      email: SEED_FIXTURES.acmeOwnerEmail,
      fullName: 'Aarav Mehta',
      passwordHash: hashPassword(SEED_FIXTURES.merchantPassword),
      emailVerifiedAt: now,
    },
  });

  const acmeDev = await client.user.upsert({
    where: { email: SEED_FIXTURES.acmeDevEmail },
    update: {},
    create: {
      email: SEED_FIXTURES.acmeDevEmail,
      fullName: 'Diya Nair',
      passwordHash: hashPassword(SEED_FIXTURES.merchantPassword),
      emailVerifiedAt: now,
    },
  });

  const acmeFinance = await client.user.upsert({
    where: { email: SEED_FIXTURES.acmeFinanceEmail },
    update: {},
    create: {
      email: SEED_FIXTURES.acmeFinanceEmail,
      fullName: 'Kabir Shah',
      passwordHash: hashPassword(SEED_FIXTURES.merchantPassword),
      emailVerifiedAt: now,
    },
  });

  const acmeViewer = await client.user.upsert({
    where: { email: SEED_FIXTURES.acmeViewerEmail },
    update: {},
    create: {
      email: SEED_FIXTURES.acmeViewerEmail,
      fullName: 'Riya Verma',
      passwordHash: hashPassword(SEED_FIXTURES.merchantPassword),
      emailVerifiedAt: now,
    },
  });

  const betaOwner = await client.user.upsert({
    where: { email: SEED_FIXTURES.betaOwnerEmail },
    update: {},
    create: {
      email: SEED_FIXTURES.betaOwnerEmail,
      fullName: 'Vikram Joshi',
      passwordHash: hashPassword(SEED_FIXTURES.merchantPassword),
      emailVerifiedAt: now,
    },
  });

  const acmeOrg = await client.organization.upsert({
    where: { slug: 'acme-commerce' },
    update: {},
    create: {
      name: 'Acme Commerce Pvt Ltd',
      slug: 'acme-commerce',
      brandName: 'Acme Commerce',
      allowedRedirectDomains: ['merchant.example', 'acme.example', 'localhost'],
      liveApproved: false,
      status: 'ACTIVE',
    },
  });

  const betaOrg = await client.organization.upsert({
    where: { slug: 'beta-retail' },
    update: {},
    create: {
      name: 'Beta Retail LLP',
      slug: 'beta-retail',
      brandName: 'Beta Retail',
      allowedRedirectDomains: ['beta.example', 'merchant.example', 'localhost'],
      liveApproved: false,
      status: 'ACTIVE',
    },
  });

  for (const m of [
    { organizationId: acmeOrg.id, userId: acmeOwner.id, role: 'OWNER' as const },
    { organizationId: acmeOrg.id, userId: acmeDev.id, role: 'DEVELOPER' as const },
    { organizationId: acmeOrg.id, userId: acmeFinance.id, role: 'FINANCE' as const },
    { organizationId: acmeOrg.id, userId: acmeViewer.id, role: 'VIEWER' as const },
    { organizationId: betaOrg.id, userId: betaOwner.id, role: 'OWNER' as const },
  ]) {
    await client.membership.upsert({
      where: {
        organizationId_userId: {
          organizationId: m.organizationId,
          userId: m.userId,
        },
      },
      update: { role: m.role },
      create: m,
    });
  }

  const existingAcmeSub = await client.subscription.findFirst({
    where: { organizationId: acmeOrg.id },
  });
  if (!existingAcmeSub) {
    const sub = await client.subscription.create({
      data: {
        organizationId: acmeOrg.id,
        planId: growthPlan.id,
        status: 'ACTIVE',
        currentPeriodStart: now,
        currentPeriodEnd: in30Days,
      },
    });
    await client.billingInvoice.create({
      data: {
        organizationId: acmeOrg.id,
        subscriptionId: sub.id,
        invoiceNumber: 'INV-2026-ACME-0001',
        amountPaise: growthPlan.pricePaise,
        status: 'PAID',
        issuedAt: now,
        dueAt: now,
        paidAt: now,
      },
    });
  }

  const existingBetaSub = await client.subscription.findFirst({
    where: { organizationId: betaOrg.id },
  });
  if (!existingBetaSub) {
    const sub = await client.subscription.create({
      data: {
        organizationId: betaOrg.id,
        planId: starterPlan.id,
        status: 'EXPIRED',
        currentPeriodStart: ago35Days,
        currentPeriodEnd: ago5Days,
      },
    });
    await client.billingInvoice.create({
      data: {
        organizationId: betaOrg.id,
        subscriptionId: sub.id,
        invoiceNumber: 'INV-2026-BETA-0001',
        amountPaise: 99900n,
        status: 'ISSUED',
        issuedAt: ago35Days,
        dueAt: ago5Days,
      },
    });
  }

  const acmeCredsEnc = encryptScopedSecret(
    JSON.stringify({ callbackSigningSecret: 'mock_acme_cb_secret_0001' }),
    'SANDBOX',
    1,
  );
  const acmeMockConn = await client.providerConnection.upsert({
    where: {
      organizationId_environment_providerCode_merchantEntityRef: {
        organizationId: acmeOrg.id,
        environment: 'SANDBOX',
        providerCode: 'mock',
        merchantEntityRef: 'default',
      },
    },
    update: {
      isDefault: true,
      providerAccountRef: `mock_acct_${acmeOrg.id.slice(-8)}`,
      verifiedIdentityMasked: `MOCK-****${acmeOrg.id.slice(-4).toUpperCase()}`,
    },
    create: {
      organizationId: acmeOrg.id,
      environment: 'SANDBOX',
      providerCode: 'mock',
      merchantEntityRef: 'default',
      businessUnit: 'main',
      displayLabel: 'Acme Sandbox Mock',
      status: 'ACTIVE',
      isDefault: true,
      priority: 10,
      configJson: { defaultScenario: 'pending' },
      credentialsEnc: acmeCredsEnc,
      credentialKeyVersion: 1,
      providerAccountRef: `mock_acct_${acmeOrg.id.slice(-8)}`,
      verifiedIdentityMasked: `MOCK-****${acmeOrg.id.slice(-4).toUpperCase()}`,
      lastVerifiedAt: now,
      healthStatus: 'HEALTHY',
      lastCheckedAt: now,
    },
  });

  await client.secretVaultEntry.upsert({
    where: {
      organizationId_ownerType_ownerId: {
        organizationId: acmeOrg.id,
        ownerType: 'PROVIDER_CONNECTION',
        ownerId: acmeMockConn.id,
      },
    },
    update: {},
    create: {
      organizationId: acmeOrg.id,
      environment: 'SANDBOX',
      ownerType: 'PROVIDER_CONNECTION',
      ownerId: acmeMockConn.id,
      keyVersion: 1,
      ciphertextEnc: acmeCredsEnc,
    },
  });

  await client.routingPolicy.upsert({
    where: {
      organizationId_environment: {
        organizationId: acmeOrg.id,
        environment: 'SANDBOX',
      },
    },
    update: { primaryConnectionId: acmeMockConn.id, isActive: true },
    create: {
      organizationId: acmeOrg.id,
      environment: 'SANDBOX',
      primaryConnectionId: acmeMockConn.id,
      isActive: true,
    },
  });

  const betaCredsEnc = encryptScopedSecret(
    JSON.stringify({ callbackSigningSecret: 'mock_beta_cb_secret_0001' }),
    'SANDBOX',
    1,
  );
  const betaMockConn = await client.providerConnection.upsert({
    where: {
      organizationId_environment_providerCode_merchantEntityRef: {
        organizationId: betaOrg.id,
        environment: 'SANDBOX',
        providerCode: 'mock',
        merchantEntityRef: 'default',
      },
    },
    update: {
      isDefault: true,
      providerAccountRef: `mock_acct_${betaOrg.id.slice(-8)}`,
      verifiedIdentityMasked: `MOCK-****${betaOrg.id.slice(-4).toUpperCase()}`,
    },
    create: {
      organizationId: betaOrg.id,
      environment: 'SANDBOX',
      providerCode: 'mock',
      merchantEntityRef: 'default',
      businessUnit: 'main',
      displayLabel: 'Beta Sandbox Mock',
      status: 'ACTIVE',
      isDefault: true,
      priority: 10,
      configJson: { defaultScenario: 'pending' },
      credentialsEnc: betaCredsEnc,
      credentialKeyVersion: 1,
      providerAccountRef: `mock_acct_${betaOrg.id.slice(-8)}`,
      verifiedIdentityMasked: `MOCK-****${betaOrg.id.slice(-4).toUpperCase()}`,
      lastVerifiedAt: now,
      healthStatus: 'HEALTHY',
      lastCheckedAt: now,
    },
  });

  await client.secretVaultEntry.upsert({
    where: {
      organizationId_ownerType_ownerId: {
        organizationId: betaOrg.id,
        ownerType: 'PROVIDER_CONNECTION',
        ownerId: betaMockConn.id,
      },
    },
    update: {},
    create: {
      organizationId: betaOrg.id,
      environment: 'SANDBOX',
      ownerType: 'PROVIDER_CONNECTION',
      ownerId: betaMockConn.id,
      keyVersion: 1,
      ciphertextEnc: betaCredsEnc,
    },
  });

  await client.routingPolicy.upsert({
    where: {
      organizationId_environment: {
        organizationId: betaOrg.id,
        environment: 'SANDBOX',
      },
    },
    update: { primaryConnectionId: betaMockConn.id, isActive: true },
    create: {
      organizationId: betaOrg.id,
      environment: 'SANDBOX',
      primaryConnectionId: betaMockConn.id,
      isActive: true,
    },
  });

  await client.apiKey.upsert({
    where: { keyHash: sha256Hex(SEED_FIXTURES.acmeSandboxApiKey) },
    update: {},
    create: {
      organizationId: acmeOrg.id,
      environment: 'SANDBOX',
      name: 'Acme Sandbox Default Key',
      keyPrefix: SEED_FIXTURES.acmeSandboxApiKey.slice(0, 14),
      keyHash: sha256Hex(SEED_FIXTURES.acmeSandboxApiKey),
      createdByUserId: acmeOwner.id,
    },
  });

  await client.apiKey.upsert({
    where: { keyHash: sha256Hex(SEED_FIXTURES.betaSandboxApiKey) },
    update: {},
    create: {
      organizationId: betaOrg.id,
      environment: 'SANDBOX',
      name: 'Beta Sandbox Default Key',
      keyPrefix: SEED_FIXTURES.betaSandboxApiKey.slice(0, 14),
      keyHash: sha256Hex(SEED_FIXTURES.betaSandboxApiKey),
      createdByUserId: betaOwner.id,
    },
  });

  const acmeWebhook = await client.webhookEndpoint.findFirst({
    where: { organizationId: acmeOrg.id, environment: 'SANDBOX' },
  });
  if (!acmeWebhook) {
    await client.webhookEndpoint.create({
      data: {
        organizationId: acmeOrg.id,
        environment: 'SANDBOX',
        url: 'https://merchant.example/webhooks/payin',
        signingSecretEnc: encryptScopedSecret(SEED_FIXTURES.acmeWebhookSecret, 'SANDBOX', 1),
        isActive: true,
        verifiedAt: now,
      },
    });
  }

  const betaWebhook = await client.webhookEndpoint.findFirst({
    where: { organizationId: betaOrg.id, environment: 'SANDBOX' },
  });
  if (!betaWebhook) {
    await client.webhookEndpoint.create({
      data: {
        organizationId: betaOrg.id,
        environment: 'SANDBOX',
        url: 'https://beta.example/webhooks/payin',
        signingSecretEnc: encryptScopedSecret(SEED_FIXTURES.betaWebhookSecret, 'SANDBOX', 1),
        isActive: true,
        verifiedAt: now,
      },
    });
  }

  const seedOrders = [
    {
      organizationId: acmeOrg.id,
      connectionId: acmeMockConn.id,
      merchantOrderId: SEED_FIXTURES.acmeSuccessOrderId,
      amountPaise: 249900n,
      mobile: '9876543210',
      redirectUrl: 'https://merchant.example/return',
      remark1: 'INV-1001',
      remark2: 'sandbox-seed',
      checkoutToken: 'seed_acme_success_checkout_token_0000001',
      internalStatus: 'VERIFIED_SUCCESS' as const,
      externalTxnStatus: 'SUCCESS' as const,
      verifiedUtr: '454525454245',
      verifiedAt: now,
    },
    {
      organizationId: acmeOrg.id,
      connectionId: acmeMockConn.id,
      merchantOrderId: SEED_FIXTURES.acmePendingOrderId,
      amountPaise: 15000n,
      mobile: '9123456789',
      redirectUrl: 'https://merchant.example/return',
      remark1: 'INV-1002',
      remark2: 'pending-demo',
      checkoutToken: SEED_FIXTURES.acmePendingCheckoutToken,
      internalStatus: 'CHECKOUT_READY' as const,
      externalTxnStatus: 'PENDING' as const,
      verifiedUtr: null,
      verifiedAt: null,
    },
    {
      organizationId: acmeOrg.id,
      connectionId: acmeMockConn.id,
      merchantOrderId: SEED_FIXTURES.acmeFailedOrderId,
      amountPaise: 50000n,
      mobile: '9988776655',
      redirectUrl: 'https://merchant.example/return',
      remark1: 'INV-1003',
      remark2: 'failed-demo',
      checkoutToken: 'seed_acme_failed_checkout_token_00000001',
      internalStatus: 'VERIFIED_FAILURE' as const,
      externalTxnStatus: 'FAILED' as const,
      verifiedUtr: null,
      verifiedAt: null,
    },
    {
      organizationId: betaOrg.id,
      connectionId: betaMockConn.id,
      merchantOrderId: SEED_FIXTURES.betaExpiredOrderId,
      amountPaise: 100n,
      mobile: '9000011111',
      redirectUrl: 'https://beta.example/return',
      remark1: 'BETA-01',
      remark2: 'before-expiry',
      checkoutToken: 'seed_beta_existing_checkout_token_000001',
      internalStatus: 'VERIFIED_SUCCESS' as const,
      externalTxnStatus: 'SUCCESS' as const,
      verifiedUtr: '999988887777',
      verifiedAt: ago5Days,
    },
  ];

  for (const o of seedOrders) {
    const existing = await client.paymentOrder.findUnique({
      where: {
        organizationId_environment_merchantOrderId: {
          organizationId: o.organizationId,
          environment: 'SANDBOX',
          merchantOrderId: o.merchantOrderId,
        },
      },
    });
    if (!existing) {
      const order = await client.paymentOrder.create({
        data: {
          organizationId: o.organizationId,
          environment: 'SANDBOX',
          merchantOrderId: o.merchantOrderId,
          amountPaise: o.amountPaise,
          currency: 'INR',
          customerMobileEnc: encryptString(o.mobile),
          customerMobileMasked: maskMobile(o.mobile),
          redirectUrl: o.redirectUrl,
          remark1: o.remark1,
          remark2: o.remark2,
          requestFingerprint: computeOrderFingerprint({
            customerMobile: o.mobile,
            amountPaise: o.amountPaise,
            redirectUrl: o.redirectUrl,
            remark1: o.remark1,
            remark2: o.remark2,
          }),
          checkoutTokenHash: sha256Hex(o.checkoutToken),
          checkoutTokenEnc: encryptString(o.checkoutToken),
          checkoutExpiresAt: in30Days,
          internalStatus: o.internalStatus,
          externalTxnStatus: o.externalTxnStatus,
          verifiedUtr: o.verifiedUtr,
          verifiedAt: o.verifiedAt,
        },
      });

      await client.routingDecision.create({
        data: {
          organizationId: o.organizationId,
          paymentOrderId: order.id,
          environment: 'SANDBOX',
          selectedConnectionId: o.connectionId,
          providerCode: 'mock',
          connectionVersion: 1,
          policyVersion: 1,
          reason: 'Deterministic seed default connection',
          candidatesJson: [{ connectionId: o.connectionId, providerCode: 'mock' }],
        },
      });

      await client.providerAttempt.create({
        data: {
          organizationId: o.organizationId,
          paymentOrderId: order.id,
          providerConnectionId: o.connectionId,
          providerCode: 'mock',
          connectionVersion: 1,
          providerOrderRef: `mock_ord_${o.merchantOrderId}`,
          providerCheckoutRef: `mock_chk_${o.merchantOrderId}`,
          status: o.internalStatus,
        },
      });

      await client.orderStateTransition.create({
        data: {
          organizationId: o.organizationId,
          paymentOrderId: order.id,
          fromStatus: 'CREATED',
          toStatus: o.internalStatus,
          reason: 'Deterministic sandbox seed fixture',
          actorType: 'SEED',
        },
      });
    }
  }

  await client.serviceHeartbeat.upsert({
    where: { serviceName: 'api' },
    update: { status: 'HEALTHY', lastSeenAt: now },
    create: { serviceName: 'api', status: 'HEALTHY', lastSeenAt: now },
  });
}
