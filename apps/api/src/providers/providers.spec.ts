import { describe, expect, it } from 'vitest';
import { decryptScopedSecret, encryptScopedSecret } from '@payorch/db';
import { PaytmProviderAdapter } from './paytm.adapter';
import { SecondaryMockProviderAdapter } from './mock-secondary.adapter';

describe('HKDF per-environment credential vault boundaries', () => {
  it('isolates SANDBOX and LIVE encrypted secrets so cross-environment decryption fails', () => {
    const sandboxCipher = encryptScopedSecret('secret_payload_1', 'SANDBOX', 1);
    expect(decryptScopedSecret(sandboxCipher, 'SANDBOX')).toBe('secret_payload_1');
    expect(() => decryptScopedSecret(sandboxCipher, 'LIVE')).toThrow(/Environment key boundary/);

    const liveCipher = encryptScopedSecret('secret_payload_live', 'LIVE', 2);
    expect(decryptScopedSecret(liveCipher, 'LIVE')).toBe('secret_payload_live');
    expect(() => decryptScopedSecret(liveCipher, 'SANDBOX')).toThrow(/Environment key boundary/);
  });
});

describe('PaytmProviderAdapter security & blocked prerequisite contract', () => {
  const adapter = new PaytmProviderAdapter();

  it('rejects any password, OTP, cookie, or CSRF credential fields immediately', async () => {
    await expect(
      adapter.verifyConnection({
        connectionId: 'c1',
        organizationId: 'org1',
        environment: 'SANDBOX',
        providerCode: 'paytm',
        connectionVersion: 1,
        merchantEntityRef: 'default',
        config: { merchantId: 'MERCH001' },
        credentials: { loginOtp: '123456' },
      }),
    ).rejects.toThrow(/never collects Paytm passwords, login OTPs/i);

    await expect(
      adapter.verifyConnection({
        connectionId: 'c1',
        organizationId: 'org1',
        environment: 'SANDBOX',
        providerCode: 'paytm',
        connectionVersion: 1,
        merchantEntityRef: 'default',
        config: { merchantId: 'MERCH001' },
        credentials: { sessionCookie: 'abc' },
      }),
    ).rejects.toThrow(/Forbidden credential type/i);
  });

  it('returns honest AWAITING_AUTHORIZATION + BLOCKED prerequisites for valid MID config', async () => {
    const res = await adapter.verifyConnection({
      connectionId: 'c1',
      organizationId: 'org1',
      environment: 'SANDBOX',
      providerCode: 'paytm',
      connectionVersion: 1,
      merchantEntityRef: 'default',
      config: { merchantId: 'MERCH_AUTH_9876', integrationMode: 'OFFICIAL_API' },
      credentials: {},
    });

    expect(res.ok).toBe(false);
    expect(res.lifecycleStatus).toBe('AWAITING_AUTHORIZATION');
    expect(res.errorCategory).toBe('BLOCKED');
    expect(res.verifiedIdentityMasked).toContain('9876');
    expect(res.missingPrerequisites?.length).toBeGreaterThanOrEqual(3);
  });

  it('throws typed BLOCKED ProviderAdapterError on checkout/status calls', async () => {
    await expect(
      adapter.initializeCheckout(
        {
          connectionId: 'c1',
          organizationId: 'org1',
          environment: 'LIVE',
          providerCode: 'paytm',
          connectionVersion: 1,
          merchantEntityRef: 'default',
          config: {},
          credentials: {},
        },
        {
          orderId: 'o1',
          merchantOrderId: 'M1',
          amountPaise: 100n,
          currency: 'INR',
          customerMobileMasked: '******3210',
          remark1: '',
          remark2: '',
          hostedCheckoutUrl: 'https://gateway.example/payment/tok',
          callbackUrl: 'https://gateway.example/api/provider-callbacks/paytm/c1',
        },
      ),
    ).rejects.toThrow(/BLOCKED/);
  });
});

describe('SecondaryMockProviderAdapter extensibility', () => {
  it('exposes distinct provider code and sandbox capabilities', async () => {
    const adapter = new SecondaryMockProviderAdapter();
    expect(adapter.code).toBe('mock_secondary');
    expect(adapter.capabilities.supportsCheckout).toBe(true);
    expect(adapter.capabilities.supportsRefunds).toBe(false);
    expect(adapter.capabilities.supportsLive).toBe(false);
  });
});
