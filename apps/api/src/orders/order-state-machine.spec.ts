import { describe, expect, it } from 'vitest';
import { decideNextOrderStatus } from './order-state-machine.service';
import { loadAndValidateEnv } from '../config/env';
import {
  generateTotpCode,
  generateTotpSecret,
  redactSensitiveMetadata,
  verifyTotpCode,
} from '../common/crypto';

describe('OrderStateMachine decision rules', () => {
  it('protects VERIFIED_SUCCESS against conflicting failure or expiry', () => {
    const res = decideNextOrderStatus('VERIFIED_SUCCESS', 'VERIFIED_FAILURE');
    expect(res.next).toBe('VERIFIED_SUCCESS');
    expect(res.changed).toBe(false);
    expect(res.needsReconciliation).toBe(true);
  });

  it('flags late VERIFIED_SUCCESS after EXPIRED as REVIEW_REQUIRED with reconciliation', () => {
    const res = decideNextOrderStatus('EXPIRED', 'VERIFIED_SUCCESS');
    expect(res.next).toBe('REVIEW_REQUIRED');
    expect(res.changed).toBe(true);
    expect(res.needsReconciliation).toBe(true);
  });

  it('flags late VERIFIED_SUCCESS after CANCELED as REVIEW_REQUIRED', () => {
    const res = decideNextOrderStatus('CANCELED', 'VERIFIED_SUCCESS');
    expect(res.next).toBe('REVIEW_REQUIRED');
    expect(res.changed).toBe(true);
    expect(res.needsReconciliation).toBe(true);
  });

  it('handles duplicate identical status idempotently', () => {
    const res = decideNextOrderStatus('VERIFIED_SUCCESS', 'VERIFIED_SUCCESS');
    expect(res.changed).toBe(false);
    expect(res.needsReconciliation).toBe(false);
  });

  it('transitions CHECKOUT_READY to VERIFIED_SUCCESS cleanly', () => {
    const res = decideNextOrderStatus('CHECKOUT_READY', 'VERIFIED_SUCCESS');
    expect(res.next).toBe('VERIFIED_SUCCESS');
    expect(res.changed).toBe(true);
    expect(res.needsReconciliation).toBe(false);
  });
});

describe('Production startup safety guards', () => {
  it('refuses to start in production if ALLOW_MOCK_PROVIDER=true', () => {
    expect(() =>
      loadAndValidateEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
        REDIS_URL: 'redis://localhost:6379',
        QUEUE_DRIVER: 'redis',
        SESSION_SECRET: 'a-very-strong-unique-merchant-session-secret-123456',
        ADMIN_SESSION_SECRET: 'a-very-strong-unique-admin-session-secret-654321',
        ENCRYPTION_KEY: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
        ALLOW_MOCK_PROVIDER: 'true',
      }),
    ).toThrow(/ALLOW_MOCK_PROVIDER/);
  });

  it('refuses to start in production with default secrets', () => {
    expect(() =>
      loadAndValidateEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
        REDIS_URL: 'redis://localhost:6379',
        QUEUE_DRIVER: 'redis',
        ALLOW_MOCK_PROVIDER: 'false',
      }),
    ).toThrow(/Default development secrets/);
  });
});

describe('TOTP MFA & PII redaction', () => {
  it('verifies generated TOTP codes', () => {
    const secret = generateTotpSecret();
    const now = Date.now();
    const code = generateTotpCode(secret, now);
    expect(verifyTotpCode(secret, code, now)).toBe(true);
    expect(verifyTotpCode(secret, '000000', now)).toBe(false);
  });

  it('redacts secrets, tokens, passwords, and mobile keys from audit metadata', () => {
    const safe = redactSensitiveMetadata({
      orderId: 'ORD-1',
      user_token: 'tok_secret',
      customerMobile: '9876543210',
      nested: { passwordHash: 'scrypt:abc', ok: true },
    });
    expect(safe.orderId).toBe('ORD-1');
    expect(safe.user_token).toBe('[REDACTED]');
    expect(safe.customerMobile).toBe('[REDACTED]');
    expect((safe.nested as Record<string, unknown>).passwordHash).toBe('[REDACTED]');
    expect((safe.nested as Record<string, unknown>).ok).toBe(true);
  });
});
