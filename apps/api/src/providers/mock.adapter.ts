import { createHmac, timingSafeEqual } from 'node:crypto';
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

export type MockScenario =
  | 'pending'
  | 'success'
  | 'failure'
  | 'timeout'
  | 'duplicate_callback'
  | 'invalid_signature'
  | 'amount_mismatch'
  | 'account_mismatch';

export class MockPaymentProviderAdapter implements PaymentProviderAdapter {
  readonly code: string = 'mock';
  readonly displayName: string = 'Deterministic Sandbox Mock Provider';
  readonly integrationType = 'MOCK' as const;
  readonly capabilities: ProviderCapabilities = {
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
  };

  protected assertSandboxAllowed(ctx: ProviderConnectionContext): void {
    if (process.env.NODE_ENV === 'production') {
      throw new ProviderAdapterError(
        'BLOCKED',
        'Mock provider is strictly prohibited in production',
      );
    }
    if (ctx.environment !== 'SANDBOX') {
      throw new ProviderAdapterError(
        'BLOCKED',
        'Mock provider can only operate in SANDBOX environment',
      );
    }
  }

  async verifyConnection(
    ctx: ProviderConnectionContext,
  ): Promise<ProviderConnectionVerificationResult> {
    this.assertSandboxAllowed(ctx);
    const secret = ctx.credentials.callbackSigningSecret;
    if (!secret || secret.length < 8) {
      return {
        ok: false,
        lifecycleStatus: 'ACTION_REQUIRED',
        errorCategory: 'CONFIGURATION',
        message:
          'callbackSigningSecret must be at least 8 characters for mock sandbox verification',
      };
    }
    const suffix = ctx.organizationId.slice(-8);
    const entityTag = ctx.merchantEntityRef === 'default' ? '' : `_${ctx.merchantEntityRef}`;
    return {
      ok: true,
      lifecycleStatus: 'ACTIVE',
      message: `${this.displayName} connection verified`,
      providerAccountRef: `${this.code}_acct_${suffix}${entityTag}`,
      verifiedIdentityMasked: `${this.code.toUpperCase()}-****${suffix.slice(-4).toUpperCase()}`,
    };
  }

  async initializeCheckout(
    ctx: ProviderConnectionContext,
    req: ProviderCheckoutInitRequest,
  ): Promise<ProviderCheckoutInitResult> {
    this.assertSandboxAllowed(ctx);
    const providerOrderRef = `${this.code}_ord_${req.orderId}`;
    const providerCheckoutRef = `${this.code}_chk_${req.orderId}`;

    return {
      providerOrderRef,
      providerCheckoutRef,
      checkoutMode: 'HOSTED_MOCK',
      eligiblePaymentMethods: this.capabilities.eligiblePaymentMethods,
      metadata: {
        sandboxOnly: true,
        providerCode: this.code,
        supportedScenarios: [
          'pending',
          'success',
          'failure',
          'timeout',
          'duplicate_callback',
          'invalid_signature',
          'amount_mismatch',
          'account_mismatch',
        ],
      },
    };
  }

  async checkStatus(
    ctx: ProviderConnectionContext,
    providerOrderRef: string,
  ): Promise<ProviderStatusCheckResult> {
    this.assertSandboxAllowed(ctx);
    return {
      outcome: 'PENDING',
      providerOrderRef,
      providerAccountRef: ctx.providerAccountRef ?? `${this.code}_acct_${ctx.organizationId.slice(-8)}`,
      providerStatusCode: `${this.code.toUpperCase()}_PENDING`,
      rawEvidence: {
        provider: this.code,
        providerOrderRef,
        queriedAt: new Date().toISOString(),
      },
    };
  }

  signMockCallback(secret: string, rawBody: string): string {
    return createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  }

  async verifyAndNormalizeEvent(
    ctx: ProviderConnectionContext,
    event: ProviderInboundEvent,
  ): Promise<NormalizedProviderEvent> {
    this.assertSandboxAllowed(ctx);
    const secret = ctx.credentials.callbackSigningSecret ?? '';
    const sigHeader = event.headers['x-mock-signature'];
    const providedSig = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;

    const expectedSig = this.signMockCallback(secret, event.rawBody);
    const validSig =
      typeof providedSig === 'string' &&
      providedSig.length === expectedSig.length &&
      timingSafeEqual(Buffer.from(providedSig, 'utf8'), Buffer.from(expectedSig, 'utf8'));

    if (!validSig) {
      return {
        valid: false,
        errorCategory: 'AUTHENTICATION',
        reason: 'Invalid mock provider callback signature',
        rawEvidence: { signatureValid: false },
      };
    }

    const body = event.parsedBody;
    const scenario = String(body.scenario ?? 'pending') as MockScenario;
    const providerOrderRef = String(body.providerOrderRef ?? '');
    const merchantOrderId = String(body.merchantOrderId ?? '');
    const providerEventId = String(body.eventId ?? '');
    const providerAccountRef =
      typeof body.providerAccountRef === 'string'
        ? body.providerAccountRef
        : (ctx.providerAccountRef ?? undefined);
    const amountPaise =
      body.amountPaise !== undefined ? BigInt(String(body.amountPaise)) : undefined;
    const currency = typeof body.currency === 'string' ? body.currency : 'INR';

    if (
      scenario === 'success' ||
      scenario === 'duplicate_callback' ||
      scenario === 'amount_mismatch' ||
      scenario === 'account_mismatch'
    ) {
      return {
        valid: true,
        providerEventId,
        providerOrderRef,
        providerAccountRef:
          scenario === 'account_mismatch' ? 'wrong_provider_account_ref' : providerAccountRef,
        merchantOrderId,
        outcome: 'VERIFIED_SUCCESS',
        amountPaise:
          scenario === 'amount_mismatch' && amountPaise !== undefined
            ? amountPaise + 100n
            : amountPaise,
        currency,
        utr: typeof body.utr === 'string' && body.utr.length > 0 ? body.utr : undefined,
        rawEvidence: body,
      };
    }

    if (scenario === 'failure') {
      return {
        valid: true,
        providerEventId,
        providerOrderRef,
        providerAccountRef,
        merchantOrderId,
        outcome: 'VERIFIED_FAILURE',
        amountPaise,
        currency,
        rawEvidence: body,
      };
    }

    if (scenario === 'timeout') {
      return {
        valid: true,
        errorCategory: 'INDETERMINATE',
        providerEventId,
        providerOrderRef,
        providerAccountRef,
        merchantOrderId,
        outcome: 'PENDING',
        amountPaise,
        currency,
        rawEvidence: { ...body, note: 'Provider timeout is non-terminal; remains PENDING' },
      };
    }

    return {
      valid: true,
      providerEventId,
      providerOrderRef,
      providerAccountRef,
      merchantOrderId,
      outcome: 'PENDING',
      amountPaise,
      currency,
      rawEvidence: body,
    };
  }

  async healthCheck(ctx: ProviderConnectionContext): Promise<ProviderHealthResult> {
    this.assertSandboxAllowed(ctx);
    return {
      healthy: true,
      status: 'HEALTHY',
      latencyMs: 1,
      message: `${this.displayName} operational`,
    };
  }
}
