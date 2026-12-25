import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parseAmountToPaise } from './money';

export const LEGACY_MESSAGES = {
  ORDER_CREATED: 'Order Created Successfully',
  PLAN_EXPIRED: 'Your Plan Expired Please Renew',
  TXN_SUCCESS: 'Transaction Successfully',
  TXN_PENDING: 'Transaction Pending',
  TXN_FAILED: 'Transaction Failed',
} as const;

export type EnvironmentMode = 'SANDBOX' | 'LIVE';

export type OrderInternalStatus =
  | 'CREATED'
  | 'CHECKOUT_READY'
  | 'PENDING'
  | 'VERIFIED_SUCCESS'
  | 'VERIFIED_FAILURE'
  | 'EXPIRED'
  | 'CANCELED'
  | 'REVIEW_REQUIRED';

export type LegacyTxnStatus = 'SUCCESS' | 'PENDING' | 'FAILED';

export function mapInternalStatusToLegacyTxnStatus(
  status: OrderInternalStatus,
): LegacyTxnStatus {
  switch (status) {
    case 'VERIFIED_SUCCESS':
      return 'SUCCESS';
    case 'VERIFIED_FAILURE':
    case 'EXPIRED':
    case 'CANCELED':
      return 'FAILED';
    case 'CREATED':
    case 'CHECKOUT_READY':
    case 'PENDING':
    case 'REVIEW_REQUIRED':
    default:
      return 'PENDING';
  }
}

export const MOBILE_REGEX = /^\d{10,15}$/;
export const ORDER_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

export const createOrderRequestSchema = z.object({
  customer_mobile: z
    .string({ required_error: 'customer_mobile is required' })
    .regex(MOBILE_REGEX, 'customer_mobile must be 10 to 15 numeric digits without whitespace'),
  user_token: z
    .string({ required_error: 'user_token is required' })
    .min(10, 'Invalid user_token')
    .max(256, 'Invalid user_token')
    .refine((v) => v.trim() === v, 'user_token must not contain leading or trailing whitespace'),
  amount: z
    .string({ required_error: 'amount is required' })
    .max(20, 'Invalid amount')
    .superRefine((val, ctx) => {
      try {
        parseAmountToPaise(val);
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: err instanceof Error ? err.message : 'Invalid amount',
        });
      }
    }),
  order_id: z
    .string({ required_error: 'order_id is required' })
    .regex(
      ORDER_ID_REGEX,
      'order_id must be 1 to 64 alphanumeric characters (plus _ or -)',
    ),
  redirect_url: z
    .string({ required_error: 'redirect_url is required' })
    .min(8, 'redirect_url is invalid')
    .max(1024, 'redirect_url is too long')
    .refine((v) => v.trim() === v, 'redirect_url must not contain leading or trailing whitespace'),
  remark1: z.string().max(255, 'remark1 exceeds 255 characters').optional().default(''),
  remark2: z.string().max(255, 'remark2 exceeds 255 characters').optional().default(''),
});

export type CreateOrderRequest = z.infer<typeof createOrderRequestSchema>;

export const checkOrderStatusRequestSchema = z.object({
  user_token: z
    .string({ required_error: 'user_token is required' })
    .min(10, 'Invalid user_token')
    .max(256, 'Invalid user_token')
    .refine((v) => v.trim() === v, 'user_token must not contain leading or trailing whitespace'),
  order_id: z
    .string({ required_error: 'order_id is required' })
    .regex(
      ORDER_ID_REGEX,
      'order_id must be 1 to 64 alphanumeric characters (plus _ or -)',
    ),
});

export type CheckOrderStatusRequest = z.infer<typeof checkOrderStatusRequestSchema>;

export interface CreateOrderSuccessResponse {
  status: true;
  message: typeof LEGACY_MESSAGES.ORDER_CREATED;
  result: {
    orderId: string;
    payment_url: string;
  };
}

export interface CheckOrderStatusResult {
  txnStatus: LegacyTxnStatus;
  orderId: string;
  amount: string;
  date: string;
  utr?: string;
}

export interface CheckOrderStatusSuccessResponse {
  status: true;
  message: string;
  result: CheckOrderStatusResult;
}

export interface PayinErrorResponse {
  status: false;
  message: string;
}

export interface RedirectUrlValidationOptions {
  allowedDomains?: string[];
  allowLocalhostHttp?: boolean;
}

const PRIVATE_IP_PATTERNS = [
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^169\.254\./,
  /^0\./,
  /^::1$/,
  /^\[::1\]$/,
];

export function validateRedirectUrl(
  rawUrl: string,
  options: RedirectUrlValidationOptions = {},
): { valid: true; normalizedUrl: string } | { valid: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { valid: false, reason: 'redirect_url must be a valid URL' };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, reason: 'redirect_url must not contain embedded credentials' };
  }

  const host = parsed.hostname.toLowerCase();
  const isLocalhost = host === 'localhost' || host === '127.0.0.1';

  if (parsed.protocol === 'https:') {
    if (!options.allowLocalhostHttp && PRIVATE_IP_PATTERNS.some((p) => p.test(host))) {
      return { valid: false, reason: 'redirect_url cannot point to a private network address' };
    }
  } else if (parsed.protocol === 'http:' && options.allowLocalhostHttp && isLocalhost) {
    // Explicitly permitted only in non-production sandbox mode
  } else {
    return { valid: false, reason: 'redirect_url must use HTTPS' };
  }

  const allowed = (options.allowedDomains ?? [])
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);

  if (allowed.length > 0) {
    const permitted = allowed.some((domain) => host === domain || host.endsWith(`.${domain}`));
    if (!permitted) {
      return {
        valid: false,
        reason: 'redirect_url domain is not in organization allowed redirect domains',
      };
    }
  }

  return { valid: true, normalizedUrl: parsed.toString() };
}

export function computeOrderFingerprint(input: {
  customerMobile: string;
  amountPaise: bigint;
  redirectUrl: string;
  remark1: string;
  remark2: string;
}): string {
  const canonical = JSON.stringify([
    input.customerMobile,
    input.amountPaise.toString(),
    input.redirectUrl,
    input.remark1,
    input.remark2,
  ]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function maskMobile(mobile: string): string {
  const digits = mobile.replace(/\D/g, '');
  if (digits.length <= 4) {
    return '****';
  }
  return `${'*'.repeat(digits.length - 4)}${digits.slice(-4)}`;
}
