import { z } from 'zod';
import {
  ProviderAdapterError,
  type NormalizedProviderEvent,
  type PaymentProviderAdapter,
  type ProviderCapabilities,
  type ProviderCheckoutInitRequest,
  type ProviderCheckoutInitResult,
  type ProviderConnectionContext,
  type ProviderConnectionVerificationResult,
  type ProviderHealthResult,
  type ProviderInboundEvent,
  type ProviderStatusCheckResult,
} from '@payorch/contracts';

const FORBIDDEN_CREDENTIAL_KEYS = [
  'password',
  'otp',
  'loginotp',
  'cookie',
  'cookies',
  'csrf',
  'csrftoken',
  'sessiontoken',
  'xsrftoken',
];

export const paytmAuthorizedConfigSchema = z
  .object({
    merchantId: z
      .string()
      .min(4, 'Authorized Paytm Merchant ID (MID) must be at least 4 characters')
      .max(64),
    businessEntityName: z.string().min(2).max(120).optional(),
    integrationMode: z
      .enum(['OFFICIAL_API', 'MERCHANT_HOSTED_CONNECTOR'])
      .default('OFFICIAL_API'),
    partnerClientId: z.string().min(4).max(128).optional(),
  })
  .strict();

export const PAYTM_MISSING_PREREQUISITES = [
  'OFFICIAL_PAYTM_API_DOCS_REQUIRED',
  'AUTHORIZED_MERCHANT_OR_PARTNER_CREDENTIALS_REQUIRED',
  'PROVIDER_APPROVED_SANDBOX_TEST_PROCEDURE_REQUIRED',
  'OFFICIAL_CALLBACK_SIGNATURE_SPEC_REQUIRED',
] as const;

export function assertNoForbiddenPaytmCredentials(
  config: Record<string, unknown>,
  credentials: Record<string, string>,
): void {
  const allKeys = [...Object.keys(config), ...Object.keys(credentials)].map((k) =>
    k.toLowerCase().replace(/[^a-z0-9]/g, ''),
  );
  for (const key of allKeys) {
    if (FORBIDDEN_CREDENTIAL_KEYS.some((bad) => key.includes(bad))) {
      throw new ProviderAdapterError(
        'REJECTED',
        'Forbidden credential type rejected: this platform never collects Paytm passwords, login OTPs, session cookies, or CSRF tokens.',
        { rejectedKeyCategory: 'UNSAFE_SESSION_OR_OTP' },
      );
    }
  }
}

/**
 * Authorized Paytm Provider Adapter.
 *
 * Security & Compliance Guarantee:
 * - Never embeds third-party Paytm login forms, collects passwords/OTPs, captures cookies/CSRF tokens,
 *   spoofs X-Forwarded-For headers, disables TLS verification, or calls undocumented dashboard endpoints.
 * - Until official Paytm Partner/Merchant API specifications and approved test/live credentials are
 *   supplied separately by the owner, all external operations return typed BLOCKED/UNAVAILABLE responses
 *   with exact missing prerequisites.
 */
export class PaytmProviderAdapter implements PaymentProviderAdapter {
  readonly code = 'paytm';
  readonly displayName = 'Paytm for Business (Authorized Integration)';
  readonly integrationType = 'OFFICIAL_API' as const;
  readonly capabilities: ProviderCapabilities = {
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
  };

  async verifyConnection(
    ctx: ProviderConnectionContext,
  ): Promise<ProviderConnectionVerificationResult> {
    assertNoForbiddenPaytmCredentials(ctx.config, ctx.credentials);

    const parsed = paytmAuthorizedConfigSchema.safeParse(ctx.config);
    if (!parsed.success) {
      return {
        ok: false,
        lifecycleStatus: 'ACTION_REQUIRED',
        errorCategory: 'CONFIGURATION',
        message: parsed.error.issues[0]?.message ?? 'Invalid Paytm authorized configuration',
      };
    }

    const mid = parsed.data.merchantId;
    const maskedMid =
      mid.length > 4 ? `PAYTM-${'*'.repeat(Math.max(4, mid.length - 4))}${mid.slice(-4)}` : 'PAYTM-****';

    return {
      ok: false,
      lifecycleStatus: 'AWAITING_AUTHORIZATION',
      errorCategory: 'BLOCKED',
      providerAccountRef: `paytm_mid_${mid}`,
      verifiedIdentityMasked: maskedMid,
      missingPrerequisites: [...PAYTM_MISSING_PREREQUISITES],
      message:
        'Configuration validated safely, but live/sandbox activation is BLOCKED until official Paytm Partner/Merchant API documentation and approved credentials are supplied. OTP/dashboard session automation is permanently disabled.',
    };
  }

  async initializeCheckout(
    _ctx: ProviderConnectionContext,
    _req: ProviderCheckoutInitRequest,
  ): Promise<ProviderCheckoutInitResult> {
    throw new ProviderAdapterError(
      'BLOCKED',
      'Paytm checkout initialization is BLOCKED: official Paytm Partner/Merchant API specification and authorized credentials have not been provisioned.',
      { missingPrerequisites: PAYTM_MISSING_PREREQUISITES },
    );
  }

  async checkStatus(
    _ctx: ProviderConnectionContext,
    _providerOrderRef: string,
  ): Promise<ProviderStatusCheckResult> {
    throw new ProviderAdapterError(
      'BLOCKED',
      'Paytm authoritative status lookup is BLOCKED until official API credentials and endpoint specifications are supplied.',
      { missingPrerequisites: PAYTM_MISSING_PREREQUISITES },
    );
  }

  async verifyAndNormalizeEvent(
    _ctx: ProviderConnectionContext,
    _event: ProviderInboundEvent,
  ): Promise<NormalizedProviderEvent> {
    return {
      valid: false,
      errorCategory: 'BLOCKED',
      reason:
        'Paytm event signature verification is BLOCKED until official callback signature specification is provisioned.',
      rawEvidence: { blocked: true },
    };
  }

  async healthCheck(_ctx: ProviderConnectionContext): Promise<ProviderHealthResult> {
    return {
      healthy: false,
      status: 'BLOCKED',
      latencyMs: 0,
      errorCategory: 'BLOCKED',
      message:
        'BLOCKED: Awaiting official Paytm Partner/Merchant API documentation and authorized credentials.',
    };
  }
}
