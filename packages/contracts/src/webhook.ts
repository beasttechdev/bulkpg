import { createHmac, timingSafeEqual } from 'node:crypto';
import type { LegacyTxnStatus } from './payin';

export const WEBHOOK_SIGNATURE_VERSION = 'v1';

export const WEBHOOK_HEADERS = {
  EVENT_ID: 'X-Webhook-Event-Id',
  TIMESTAMP: 'X-Webhook-Timestamp',
  SIGNATURE: 'X-Webhook-Signature',
  SIGNATURE_VERSION: 'X-Webhook-Signature-Version',
} as const;

export interface MerchantWebhookPayload {
  status: LegacyTxnStatus;
  order_id: string;
  customer_mobile: string;
  amount: string;
  remark1: string;
  remark2: string;
}

/**
 * Serializes the exact backward-compatible form-encoded merchant webhook body.
 * No extra fields or authentication tokens are added to the body.
 */
export function buildWebhookFormBody(payload: MerchantWebhookPayload): string {
  const params = new URLSearchParams();
  params.set('status', payload.status);
  params.set('order_id', payload.order_id);
  params.set('customer_mobile', payload.customer_mobile);
  params.set('amount', payload.amount);
  params.set('remark1', payload.remark1);
  params.set('remark2', payload.remark2);
  return params.toString();
}

/**
 * Computes HMAC-SHA256 signature over `${timestamp}.${rawBody}`.
 */
export function signWebhookPayload(
  rawBody: string,
  secret: string,
  timestamp: string,
): string {
  return createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');
}

export function buildSignedWebhookRequest(input: {
  eventId: string;
  payload: MerchantWebhookPayload;
  signingSecret: string;
  timestampSeconds?: number;
}): {
  rawBody: string;
  headers: Record<string, string>;
} {
  const rawBody = buildWebhookFormBody(input.payload);
  const timestamp = String(input.timestampSeconds ?? Math.floor(Date.now() / 1000));
  const signature = signWebhookPayload(rawBody, input.signingSecret, timestamp);

  return {
    rawBody,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      [WEBHOOK_HEADERS.EVENT_ID]: input.eventId,
      [WEBHOOK_HEADERS.TIMESTAMP]: timestamp,
      [WEBHOOK_HEADERS.SIGNATURE]: signature,
      [WEBHOOK_HEADERS.SIGNATURE_VERSION]: WEBHOOK_SIGNATURE_VERSION,
    },
  };
}

export function verifyWebhookSignature(input: {
  rawBody: string;
  signature: string;
  timestamp: string;
  secret: string;
  nowSeconds?: number;
  replayWindowSeconds?: number;
}): { valid: true } | { valid: false; reason: string } {
  const replayWindow = input.replayWindowSeconds ?? 300;
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ts = Number(input.timestamp);

  if (!Number.isInteger(ts) || ts <= 0) {
    return { valid: false, reason: 'Invalid webhook timestamp' };
  }
  if (Math.abs(now - ts) > replayWindow) {
    return { valid: false, reason: 'Webhook timestamp outside replay window' };
  }

  const expected = signWebhookPayload(input.rawBody, input.secret, input.timestamp);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(input.signature ?? '', 'utf8');

  if (expectedBuf.length !== providedBuf.length) {
    return { valid: false, reason: 'Signature mismatch' };
  }
  if (!timingSafeEqual(expectedBuf, providedBuf)) {
    return { valid: false, reason: 'Signature mismatch' };
  }
  return { valid: true };
}
