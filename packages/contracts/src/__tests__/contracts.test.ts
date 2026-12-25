import { describe, expect, it } from 'vitest';
import {
  assertSafeOutboundUrlSyntax,
  buildSignedWebhookRequest,
  computeOrderFingerprint,
  formatIstTimestamp,
  formatPaiseToDecimal,
  formatPaiseToFixed,
  isBlockedIpAddress,
  mapInternalStatusToLegacyTxnStatus,
  maskMobile,
  parseAmountToPaise,
  PERMISSIONS,
  ProviderAdapterError,
  roleHasPermissions,
  validateRedirectUrl,
  verifyWebhookSignature,
  WEBHOOK_HEADERS,
} from '../index';

describe('money utilities (integer paise)', () => {
  it('parses valid decimal amounts strictly without floating point', () => {
    expect(parseAmountToPaise('1')).toBe(100n);
    expect(parseAmountToPaise('1.5')).toBe(150n);
    expect(parseAmountToPaise('1.05')).toBe(105n);
    expect(parseAmountToPaise('0.01')).toBe(1n);
    expect(parseAmountToPaise('19.99')).toBe(1999n);
    expect(parseAmountToPaise('999999.99')).toBe(99999999n);
  });

  it('rejects invalid amounts, whitespace, >2 decimals, zero, negative', () => {
    for (const bad of ['', '0', '0.00', '-10', '+10', ' 10', '10 ', '1.005', '1e2', 'abc', '01']) {
      expect(() => parseAmountToPaise(bad)).toThrow();
    }
  });

  it('formats paise without unnecessary trailing zeros', () => {
    expect(formatPaiseToDecimal(100n)).toBe('1');
    expect(formatPaiseToDecimal(150n)).toBe('1.5');
    expect(formatPaiseToDecimal(105n)).toBe('1.05');
    expect(formatPaiseToDecimal(123400n)).toBe('1234');
    expect(formatPaiseToFixed(150n)).toBe('1.50');
  });
});

describe('IST timestamp formatting', () => {
  it('converts UTC Date to Asia/Kolkata YYYY-MM-DD HH:mm:ss', () => {
    // 2024-01-12T07:52:08.000Z + 05:30 = 2024-01-12 13:22:08 IST
    const d = new Date('2024-01-12T07:52:08.000Z');
    expect(formatIstTimestamp(d)).toBe('2024-01-12 13:22:08');
  });
});

describe('redirect URL & mobile masking & fingerprint', () => {
  it('validates HTTPS redirect URLs and blocks open/unsafe protocols', () => {
    expect(validateRedirectUrl('https://merchant.example/cb').valid).toBe(true);
    expect(validateRedirectUrl('javascript:alert(1)').valid).toBe(false);
    expect(validateRedirectUrl('http://merchant.example/cb').valid).toBe(false);
    expect(validateRedirectUrl('https://127.0.0.1/cb').valid).toBe(false);
    expect(
      validateRedirectUrl('http://localhost:3000/return', { allowLocalhostHttp: true }).valid,
    ).toBe(true);
    expect(
      validateRedirectUrl('https://evil.example/cb', {
        allowedDomains: ['merchant.example'],
      }).valid,
    ).toBe(false);
    expect(
      validateRedirectUrl('https://shop.merchant.example/cb', {
        allowedDomains: ['merchant.example'],
      }).valid,
    ).toBe(true);
  });

  it('masks mobile numbers safely', () => {
    expect(maskMobile('9876543210')).toBe('******3210');
    expect(maskMobile('1234')).toBe('****');
  });

  it('computes deterministic request fingerprints', () => {
    const a = computeOrderFingerprint({
      customerMobile: '9876543210',
      amountPaise: 100n,
      redirectUrl: 'https://merchant.example/cb',
      remark1: 'r1',
      remark2: '',
    });
    const b = computeOrderFingerprint({
      customerMobile: '9876543210',
      amountPaise: 100n,
      redirectUrl: 'https://merchant.example/cb',
      remark1: 'r1',
      remark2: '',
    });
    const c = computeOrderFingerprint({
      customerMobile: '9876543210',
      amountPaise: 200n,
      redirectUrl: 'https://merchant.example/cb',
      remark1: 'r1',
      remark2: '',
    });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe('webhook signing & verification', () => {
  it('produces exact legacy form fields and valid HMAC signature headers', () => {
    const secret = 'whsec_test_secret_1234567890';
    const ts = 1705046528;
    const req = buildSignedWebhookRequest({
      eventId: 'evt_123',
      signingSecret: secret,
      timestampSeconds: ts,
      payload: {
        status: 'SUCCESS',
        order_id: '8787772321800',
        customer_mobile: '9876543210',
        amount: '1',
        remark1: 'hello',
        remark2: '',
      },
    });

    const parsed = new URLSearchParams(req.rawBody);
    expect(Array.from(parsed.keys())).toEqual([
      'status',
      'order_id',
      'customer_mobile',
      'amount',
      'remark1',
      'remark2',
    ]);
    expect(parsed.get('status')).toBe('SUCCESS');
    expect(parsed.get('remark2')).toBe('');

    const verifyOk = verifyWebhookSignature({
      rawBody: req.rawBody,
      signature: req.headers[WEBHOOK_HEADERS.SIGNATURE] ?? '',
      timestamp: req.headers[WEBHOOK_HEADERS.TIMESTAMP] ?? '',
      secret,
      nowSeconds: ts + 30,
    });
    expect(verifyOk).toEqual({ valid: true });

    const verifyReplay = verifyWebhookSignature({
      rawBody: req.rawBody,
      signature: req.headers[WEBHOOK_HEADERS.SIGNATURE] ?? '',
      timestamp: req.headers[WEBHOOK_HEADERS.TIMESTAMP] ?? '',
      secret,
      nowSeconds: ts + 600,
    });
    expect(verifyReplay.valid).toBe(false);

    const verifyTampered = verifyWebhookSignature({
      rawBody: `${req.rawBody}&extra=1`,
      signature: req.headers[WEBHOOK_HEADERS.SIGNATURE] ?? '',
      timestamp: req.headers[WEBHOOK_HEADERS.TIMESTAMP] ?? '',
      secret,
      nowSeconds: ts + 10,
    });
    expect(verifyTampered.valid).toBe(false);
  });
});

describe('RBAC & status mapping', () => {
  it('enforces role permission boundaries', () => {
    expect(roleHasPermissions('OWNER', [PERMISSIONS.API_KEYS_MANAGE_LIVE])).toBe(true);
    expect(roleHasPermissions('DEVELOPER', [PERMISSIONS.API_KEYS_MANAGE_TEST])).toBe(true);
    expect(roleHasPermissions('DEVELOPER', [PERMISSIONS.API_KEYS_MANAGE_LIVE])).toBe(false);
    expect(roleHasPermissions('VIEWER', [PERMISSIONS.ORDERS_EXPORT])).toBe(false);
    expect(roleHasPermissions('FINANCE', [PERMISSIONS.ORDERS_EXPORT])).toBe(true);
  });

  it('maps internal statuses cleanly to legacy txnStatus', () => {
    expect(mapInternalStatusToLegacyTxnStatus('VERIFIED_SUCCESS')).toBe('SUCCESS');
    expect(mapInternalStatusToLegacyTxnStatus('VERIFIED_FAILURE')).toBe('FAILED');
    expect(mapInternalStatusToLegacyTxnStatus('EXPIRED')).toBe('FAILED');
    expect(mapInternalStatusToLegacyTxnStatus('CANCELED')).toBe('FAILED');
    expect(mapInternalStatusToLegacyTxnStatus('CHECKOUT_READY')).toBe('PENDING');
    expect(mapInternalStatusToLegacyTxnStatus('REVIEW_REQUIRED')).toBe('PENDING');
  });
});

describe('SSRF outbound URL & private IP protection', () => {
  it('blocks loopback, RFC1918, cloud metadata, and IPv6 local addresses', () => {
    for (const ip of [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.5.1',
      '192.168.1.10',
      '169.254.169.254',
      '0.0.0.0',
      '::1',
      'fe80::1',
      'fc00::1',
      '::ffff:127.0.0.1',
    ]) {
      expect(isBlockedIpAddress(ip)).toBe(true);
    }
    expect(isBlockedIpAddress('93.184.216.34')).toBe(false);
  });

  it('rejects metadata, internal, non-HTTPS, and credentialed webhook URLs', () => {
    expect(assertSafeOutboundUrlSyntax('https://169.254.169.254/latest/meta-data').safe).toBe(false);
    expect(assertSafeOutboundUrlSyntax('http://metadata.google.internal/computeMetadata').safe).toBe(false);
    expect(assertSafeOutboundUrlSyntax('https://user:pass@merchant.example/hook').safe).toBe(false);
    expect(assertSafeOutboundUrlSyntax('http://merchant.example/hook').safe).toBe(false);
    expect(assertSafeOutboundUrlSyntax('https://merchant.example/webhooks/payin').safe).toBe(true);
    expect(
      assertSafeOutboundUrlSyntax('http://127.0.0.1:4555/hook', { allowLocalhostHttp: true }).safe,
    ).toBe(true);
  });

  it('constructs typed ProviderAdapterError with standard error categories', () => {
    const err = new ProviderAdapterError('BLOCKED', 'Missing official Paytm prerequisites', {
      missing: ['OFFICIAL_PAYTM_API_DOCS_REQUIRED'],
    });
    expect(err.category).toBe('BLOCKED');
    expect(err.name).toBe('ProviderAdapterError');
  });
});
