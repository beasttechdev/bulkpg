import type { EnvironmentMode } from './payin';

export const PROVIDER_CONNECTION_STATUSES = [
  'DRAFT',
  'AWAITING_AUTHORIZATION',
  'VERIFYING',
  'ACTIVE',
  'ACTION_REQUIRED',
  'DISCONNECTED',
  'SUSPENDED',
  'ERROR',
] as const;

export type ProviderConnectionLifecycleStatus =
  (typeof PROVIDER_CONNECTION_STATUSES)[number];

export const PROVIDER_ERROR_CATEGORIES = [
  'AUTHENTICATION',
  'CONFIGURATION',
  'REJECTED',
  'UNAVAILABLE',
  'THROTTLED',
  'INDETERMINATE',
  'BLOCKED',
] as const;

export type ProviderErrorCategory = (typeof PROVIDER_ERROR_CATEGORIES)[number];

export const RECONCILIATION_CATEGORIES = [
  'PENDING_TOO_LONG',
  'UNKNOWN_ATTEMPT',
  'AMOUNT_MISMATCH',
  'CURRENCY_MISMATCH',
  'ACCOUNT_MISMATCH',
  'DUPLICATE_EVIDENCE',
  'LATE_SUCCESS',
  'DISPUTED_OBSERVATION',
  'MISSING_REPORT',
  'DISCONNECTED_PROVIDER',
  'CONFLICTING_OR_LATE_EVENT',
] as const;

export type ReconciliationCategory = (typeof RECONCILIATION_CATEGORIES)[number];

export class ProviderAdapterError extends Error {
  constructor(
    public readonly category: ProviderErrorCategory,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ProviderAdapterError';
  }
}

export interface ProviderCapabilities {
  supportsCheckout: boolean;
  eligiblePaymentMethods: string[];
  supportsStatusLookup: boolean;
  supportsWebhooks: boolean;
  supportsDynamicQr: boolean;
  supportsRefunds: boolean;
  supportsSettlements: boolean;
  supportsReporting: boolean;
  supportsAccountHealth: boolean;
  supportsSandbox: boolean;
  supportsLive: boolean;
}

export interface ProviderConnectionContext {
  connectionId: string;
  organizationId: string;
  environment: EnvironmentMode;
  providerCode: string;
  connectionVersion: number;
  merchantEntityRef: string;
  providerAccountRef?: string | null;
  config: Record<string, unknown>;
  credentials: Record<string, string>;
}

export interface ProviderConnectionVerificationResult {
  ok: boolean;
  lifecycleStatus: ProviderConnectionLifecycleStatus;
  errorCategory?: ProviderErrorCategory;
  message: string;
  providerAccountRef?: string;
  verifiedIdentityMasked?: string;
  missingPrerequisites?: string[];
}

export interface ProviderCheckoutInitRequest {
  orderId: string;
  merchantOrderId: string;
  amountPaise: bigint;
  currency: 'INR';
  customerMobileMasked: string;
  remark1: string;
  remark2: string;
  hostedCheckoutUrl: string;
  callbackUrl: string;
}

export interface ProviderCheckoutInitResult {
  providerOrderRef: string;
  providerCheckoutRef: string;
  checkoutMode: 'HOSTED_REDIRECT' | 'HOSTED_MOCK';
  providerRedirectUrl?: string;
  eligiblePaymentMethods?: string[];
  metadata: Record<string, unknown>;
}

export interface ProviderCustomerSessionRequest {
  providerOrderRef: string;
  amountPaise: bigint;
  /** Where the provider sends the customer's browser afterwards. */
  returnUrl: string;
}

/** A form the customer's browser posts to the provider's own payment page. */
export interface ProviderCustomerSession {
  action: string;
  fields: Record<string, string>;
}

export type NormalizedProviderOutcome =
  | 'PENDING'
  | 'VERIFIED_SUCCESS'
  | 'VERIFIED_FAILURE'
  | 'EXPIRED';

export interface ProviderStatusCheckResult {
  outcome: NormalizedProviderOutcome;
  /** The provider knows of no payment for this order: safe to expire once nobody can pay any more. */
  noPaymentAttempt?: boolean;
  providerOrderRef: string;
  providerAccountRef?: string;
  amountPaise?: bigint;
  currency?: string;
  utr?: string;
  providerStatusCode: string;
  verifiedAt?: Date;
  errorCategory?: ProviderErrorCategory;
  rawEvidence: Record<string, unknown>;
}

export interface ProviderInboundEvent {
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  parsedBody: Record<string, unknown>;
}

export interface NormalizedProviderEvent {
  valid: boolean;
  errorCategory?: ProviderErrorCategory;
  reason?: string;
  providerEventId?: string;
  providerOrderRef?: string;
  providerAccountRef?: string;
  merchantOrderId?: string;
  outcome?: NormalizedProviderOutcome;
  amountPaise?: bigint;
  currency?: string;
  utr?: string;
  rawEvidence: Record<string, unknown>;
}

export interface ProviderHealthResult {
  healthy: boolean;
  status: 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY' | 'BLOCKED';
  latencyMs: number;
  message: string;
  errorCategory?: ProviderErrorCategory;
}

export interface PaymentProviderAdapter {
  readonly code: string;
  readonly displayName: string;
  readonly integrationType:
    | 'MOCK'
    | 'OFFICIAL_API'
    | 'PROVIDER_HOSTED_OAUTH'
    | 'MERCHANT_HOSTED_CONNECTOR';
  readonly capabilities: ProviderCapabilities;

  verifyConnection(
    ctx: ProviderConnectionContext,
  ): Promise<ProviderConnectionVerificationResult>;

  initializeCheckout(
    ctx: ProviderConnectionContext,
    req: ProviderCheckoutInitRequest,
  ): Promise<ProviderCheckoutInitResult>;

  /** Providers with their own payment page. Called each time the customer chooses to pay. */
  createCustomerSession?(
    ctx: ProviderConnectionContext,
    req: ProviderCustomerSessionRequest,
  ): Promise<ProviderCustomerSession>;

  checkStatus(
    ctx: ProviderConnectionContext,
    providerOrderRef: string,
  ): Promise<ProviderStatusCheckResult>;

  verifyAndNormalizeEvent(
    ctx: ProviderConnectionContext,
    event: ProviderInboundEvent,
  ): Promise<NormalizedProviderEvent>;

  healthCheck(ctx: ProviderConnectionContext): Promise<ProviderHealthResult>;
}
