import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  formatPaiseToFixed,
  parseAmountToPaise,
  ProviderAdapterError,
  type NormalizedProviderEvent,
  type PaymentProviderAdapter,
  type ProviderCapabilities,
  type ProviderCheckoutInitRequest,
  type ProviderCheckoutInitResult,
  type ProviderConnectionContext,
  type ProviderConnectionVerificationResult,
  type ProviderCustomerSession,
  type ProviderCustomerSessionRequest,
  type ProviderHealthResult,
  type ProviderInboundEvent,
  type ProviderStatusCheckResult,
} from '@payorch/contracts';
import { isPaytmMerchantKey, paytmParamString, signPaytm, verifyPaytm } from './paytm-checksum';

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
      .regex(/^[A-Za-z0-9_-]{4,64}$/, 'Enter the Merchant ID (MID) exactly as shown in the Paytm dashboard'),
    businessEntityName: z.string().min(2).max(120).optional(),
    integrationMode: z.enum(['OFFICIAL_API']).default('OFFICIAL_API'),
    websiteName: z
      .string()
      .regex(/^[A-Za-z0-9_-]{2,30}$/, 'Website name may only contain letters, numbers, - and _')
      .optional(),
  })
  .strict();

export const PAYTM_MISSING_PREREQUISITES = ['PAYTM_MERCHANT_KEY_REQUIRED'] as const;

/** SANDBOX always talks to Paytm staging and LIVE to production, so test money can never look real. */
export const PAYTM_HOSTS = {
  SANDBOX: 'https://securestage.paytmpayments.com',
  LIVE: 'https://secure.paytmpayments.com',
} as const;

/** Paytm reports its own problems and unusable requests as TXN_FAILURE too. These say nothing about the payment. */
const NOT_ABOUT_THE_PAYMENT = new Set(['330', '335', '343', '501']);
/** No payment was ever attempted for this order. */
const NO_SUCH_PAYMENT = new Set(['331', '334']);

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

type PaytmReply = { head?: Record<string, unknown>; body?: Record<string, unknown> };
const text = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');

/**
 * Paytm Payment Gateway through its official API, with the merchant's own MID and Merchant Key.
 *
 * - The customer pays on Paytm's page; card, bank and UPI details never reach this platform.
 * - Passwords, OTPs, cookies and dashboard sessions are refused.
 * - A callback counts only with a valid signature, and even then the outcome is read from Paytm's status API.
 * - A provider problem is an error or PENDING, never a failed payment.
 */
export class PaytmProviderAdapter implements PaymentProviderAdapter {
  readonly code = 'paytm';
  readonly displayName = 'Paytm Payment Gateway';
  readonly integrationType = 'OFFICIAL_API' as const;
  readonly capabilities: ProviderCapabilities = {
    supportsCheckout: true,
    eligiblePaymentMethods: ['PAYTM_HOSTED'],
    supportsStatusLookup: true,
    supportsWebhooks: true,
    supportsDynamicQr: false,
    supportsRefunds: false,
    supportsSettlements: false,
    supportsReporting: false,
    supportsAccountHealth: true,
    supportsSandbox: true,
    supportsLive: true,
  };

  constructor(private readonly hosts: Record<'SANDBOX' | 'LIVE', string> = PAYTM_HOSTS) {}

  private account(ctx: ProviderConnectionContext) {
    const config = paytmAuthorizedConfigSchema.safeParse(ctx.config);
    if (!config.success) {
      throw new ProviderAdapterError('CONFIGURATION', 'The Paytm connection has invalid settings');
    }
    if (!isPaytmMerchantKey(ctx.credentials.merchantKey)) {
      throw new ProviderAdapterError('CONFIGURATION', 'The Paytm Merchant Key is missing; reconnect Paytm');
    }
    return {
      mid: config.data.merchantId,
      key: ctx.credentials.merchantKey,
      host: this.hosts[ctx.environment],
      website: config.data.websiteName ?? (ctx.environment === 'LIVE' ? 'DEFAULT' : 'WEBSTAGING'),
    };
  }

  private async post(url: string, body: Record<string, unknown>, key: string): Promise<PaytmReply> {
    // The signature covers the exact text of the body, so the same text is sent
    const signed = JSON.stringify(body);
    const payload = `{"body":${signed},"head":{"version":"v1","channelId":"WEB","signature":${JSON.stringify(signPaytm(signed, key))}}}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new ProviderAdapterError('UNAVAILABLE', 'Paytm could not be reached. Please try again.');
    }
    if (res.status === 429) {
      throw new ProviderAdapterError('THROTTLED', 'Paytm is receiving too many requests. Please try again.');
    }
    const reply = (await res.json().catch(() => null)) as PaytmReply | null;
    if (!res.ok || !reply || typeof reply.body !== 'object' || reply.body === null) {
      throw new ProviderAdapterError('UNAVAILABLE', 'Paytm did not give a usable answer. Please try again.');
    }
    return reply;
  }

  private async initiate(
    ctx: ProviderConnectionContext,
    order: { orderRef: string; amountPaise: bigint; callbackUrl: string },
  ): Promise<{ code: string; message: string; txnToken: string }> {
    const a = this.account(ctx);
    const query = new URLSearchParams({ mid: a.mid, orderId: order.orderRef });
    const reply = await this.post(
      `${a.host}/theia/api/v1/initiateTransaction?${query}`,
      {
        requestType: 'Payment',
        mid: a.mid,
        websiteName: a.website,
        orderId: order.orderRef,
        callbackUrl: order.callbackUrl,
        txnAmount: { value: formatPaiseToFixed(order.amountPaise), currency: 'INR' },
        userInfo: { custId: `C${order.orderRef}` },
      },
      a.key,
    );
    const info = (reply.body?.resultInfo ?? {}) as Record<string, unknown>;
    const ok = text(info.resultStatus) === 'S';
    return {
      code: text(info.resultCode),
      message: text(info.resultMsg).slice(0, 160),
      txnToken: ok ? text(reply.body?.txnToken) : '',
    };
  }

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
        message: parsed.error.issues[0]?.message ?? 'Invalid Paytm settings',
      };
    }

    const mid = parsed.data.merchantId;
    const identity = {
      providerAccountRef: `paytm_mid_${mid}`,
      verifiedIdentityMasked:
        mid.length > 4 ? `PAYTM-${'*'.repeat(Math.max(4, mid.length - 4))}${mid.slice(-4)}` : 'PAYTM-****',
    };
    if (!ctx.credentials.merchantKey) {
      return {
        ok: false,
        lifecycleStatus: 'AWAITING_AUTHORIZATION',
        errorCategory: 'CONFIGURATION',
        ...identity,
        missingPrerequisites: [...PAYTM_MISSING_PREREQUISITES],
        message: 'Add the Merchant Key from the Paytm dashboard (Developer Settings, API Keys) to activate this connection.',
      };
    }
    const failed = (
      errorCategory: 'CONFIGURATION' | 'AUTHENTICATION' | 'UNAVAILABLE' | 'THROTTLED',
      message: string,
    ): ProviderConnectionVerificationResult => ({
      ok: false,
      lifecycleStatus: 'ACTION_REQUIRED',
      errorCategory,
      ...identity,
      message,
    });
    if (!isPaytmMerchantKey(ctx.credentials.merchantKey)) {
      return failed('CONFIGURATION', 'The Paytm Merchant Key has exactly 16 characters. Copy it again without spaces.');
    }

    // Opens an unpaid 1 rupee order nobody is sent to: the only answer that proves MID, key and website together
    try {
      const r = await this.initiate(ctx, {
        orderRef: `VERIFY${randomBytes(12).toString('hex')}`,
        amountPaise: 100n,
        callbackUrl: 'https://example.com/',
      });
      if (r.txnToken) {
        return { ok: true, lifecycleStatus: 'ACTIVE', ...identity, message: 'Paytm accepted the Merchant ID and Merchant Key.' };
      }
      const side = ctx.environment === 'LIVE' ? 'production' : 'staging (test)';
      return failed(
        'AUTHENTICATION',
        `Paytm did not accept these details (code ${r.code || 'unknown'}). Check that MID and Merchant Key are the ${side} ones.`,
      );
    } catch (err) {
      if (err instanceof ProviderAdapterError) {
        return failed(err.category === 'THROTTLED' ? 'THROTTLED' : 'UNAVAILABLE', err.message);
      }
      throw err;
    }
  }

  /** Nothing is sent to Paytm yet: its payment token lives 15 minutes, so it is fetched when the customer pays. */
  async initializeCheckout(
    ctx: ProviderConnectionContext,
    req: ProviderCheckoutInitRequest,
  ): Promise<ProviderCheckoutInitResult> {
    this.account(ctx);
    if (!/^[A-Za-z0-9]{1,50}$/.test(req.orderId)) {
      throw new ProviderAdapterError('CONFIGURATION', 'The order reference cannot be used with Paytm');
    }
    return {
      providerOrderRef: req.orderId,
      providerCheckoutRef: `paytm_${req.orderId}`,
      checkoutMode: 'HOSTED_REDIRECT',
      eligiblePaymentMethods: this.capabilities.eligiblePaymentMethods,
      metadata: { providerCode: this.code },
    };
  }

  async createCustomerSession(
    ctx: ProviderConnectionContext,
    req: ProviderCustomerSessionRequest,
  ): Promise<ProviderCustomerSession> {
    const a = this.account(ctx);
    const r = await this.initiate(ctx, {
      orderRef: req.providerOrderRef,
      amountPaise: req.amountPaise,
      callbackUrl: req.returnUrl,
    });
    if (!r.txnToken) {
      throw new ProviderAdapterError('REJECTED', 'Paytm did not open the payment', { code: r.code, message: r.message });
    }
    const query = new URLSearchParams({ mid: a.mid, orderId: req.providerOrderRef });
    return {
      action: `${a.host}/theia/api/v1/showPaymentPage?${query}`,
      fields: { mid: a.mid, orderId: req.providerOrderRef, txnToken: r.txnToken },
    };
  }

  async checkStatus(
    ctx: ProviderConnectionContext,
    providerOrderRef: string,
  ): Promise<ProviderStatusCheckResult> {
    const a = this.account(ctx);
    const reply = await this.post(`${a.host}/v3/order/status`, { mid: a.mid, orderId: providerOrderRef }, a.key);
    const b = reply.body ?? {};
    const info = (b.resultInfo ?? {}) as Record<string, unknown>;
    const status = text(info.resultStatus);
    const code = text(info.resultCode);
    const base = {
      providerOrderRef,
      providerStatusCode: `${status || 'UNKNOWN'}:${code}`.slice(0, 60),
      rawEvidence: {
        provider: this.code,
        resultStatus: status,
        resultCode: code,
        resultMsg: text(info.resultMsg).slice(0, 200),
        txnId: text(b.txnId),
        bankTxnId: text(b.bankTxnId),
        paymentMode: text(b.paymentMode),
        gatewayName: text(b.gatewayName),
        txnDate: text(b.txnDate),
      },
    };

    if (status === 'NO_RECORD_FOUND' || NO_SUCH_PAYMENT.has(code)) {
      return { ...base, outcome: 'PENDING', noPaymentAttempt: true };
    }
    if (NOT_ABOUT_THE_PAYMENT.has(code)) {
      throw new ProviderAdapterError('UNAVAILABLE', `Paytm could not check this order (code ${code}).`);
    }
    if (status !== 'TXN_SUCCESS' && status !== 'TXN_FAILURE') return { ...base, outcome: 'PENDING' };

    // A final answer must be about this very order
    if (text(b.orderId) !== providerOrderRef) {
      throw new ProviderAdapterError('INDETERMINATE', 'Paytm answered about a different order.');
    }
    if (status === 'TXN_FAILURE') return { ...base, outcome: 'VERIFIED_FAILURE' };

    let amountPaise: bigint;
    try {
      amountPaise = parseAmountToPaise(text(b.txnAmount));
    } catch {
      throw new ProviderAdapterError('INDETERMINATE', 'Paytm reported a payment without a readable amount.');
    }
    return {
      ...base,
      outcome: 'VERIFIED_SUCCESS',
      providerAccountRef: `paytm_mid_${text(b.mid) || 'missing'}`,
      amountPaise,
      currency: 'INR',
      utr: text(b.bankTxnId) || undefined,
      verifiedAt: new Date(),
    };
  }

  async verifyAndNormalizeEvent(
    ctx: ProviderConnectionContext,
    event: ProviderInboundEvent,
  ): Promise<NormalizedProviderEvent> {
    const a = this.account(ctx);
    const params: Record<string, string> = {};
    for (const [k, v] of Object.entries(event.parsedBody)) {
      if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) params[k] = v === null ? '' : String(v);
    }
    const orderRef = params.ORDERID ?? '';
    if (!orderRef || params.MID !== a.mid || !verifyPaytm(paytmParamString(params), a.key, params.CHECKSUMHASH)) {
      return {
        valid: false,
        errorCategory: 'AUTHENTICATION',
        reason: 'Invalid Paytm callback signature',
        rawEvidence: { signatureValid: false },
      };
    }

    const signed = {
      valid: true as const,
      providerEventId: params.TXNID ? `${params.TXNID}:${params.STATUS ?? ''}` : undefined,
      providerOrderRef: orderRef,
    };
    try {
      const s = await this.checkStatus(ctx, orderRef);
      return {
        ...signed,
        outcome: s.outcome,
        amountPaise: s.amountPaise,
        currency: s.currency,
        utr: s.utr,
        providerAccountRef: s.providerAccountRef,
        rawEvidence: { ...s.rawEvidence, callbackStatus: params.STATUS ?? '' },
      };
    } catch (err) {
      if (!(err instanceof ProviderAdapterError)) throw err;
      // The scheduled check asks again
      return {
        ...signed,
        errorCategory: err.category,
        outcome: 'PENDING',
        rawEvidence: { provider: this.code, callbackStatus: params.STATUS ?? '', note: 'Status not confirmed yet' },
      };
    }
  }

  async healthCheck(ctx: ProviderConnectionContext): Promise<ProviderHealthResult> {
    const started = Date.now();
    try {
      await this.checkStatus(ctx, `HEALTH${randomBytes(12).toString('hex')}`);
      return { healthy: true, status: 'HEALTHY', latencyMs: Date.now() - started, message: 'Paytm answers for this account' };
    } catch (err) {
      if (!(err instanceof ProviderAdapterError)) throw err;
      return {
        healthy: false,
        // DEGRADED keeps routing: a short outage must not switch a merchant off until somebody checks again
        status: err.category === 'CONFIGURATION' ? 'UNHEALTHY' : 'DEGRADED',
        latencyMs: Date.now() - started,
        errorCategory: err.category,
        message: err.message,
      };
    }
  }
}
