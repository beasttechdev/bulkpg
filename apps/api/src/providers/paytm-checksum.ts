import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Paytm request/callback signature, compatible with Paytm's official checksum library:
 * AES-128-CBC over `sha256(data|salt) + salt`, keyed with the 16-byte Merchant Key.
 */
const IV = '@@@@&&&&####$$$$';
const SALT_LENGTH = 4;

export function isPaytmMerchantKey(key: unknown): key is string {
  return typeof key === 'string' && /^[\x21-\x7e]{16}$/.test(key);
}

/** Form parameters are joined by sorted name; the signature itself is never part of the data. */
export function paytmParamString(params: Record<string, string>): string {
  return Object.keys(params)
    .filter((k) => k !== 'CHECKSUMHASH')
    .sort()
    .map((k) => {
      const value = params[k] ?? '';
      return value.toLowerCase() === 'null' ? '' : value;
    })
    .join('|');
}

function digest(data: string, salt: string): string {
  return createHash('sha256').update(`${data}|${salt}`, 'utf8').digest('hex') + salt;
}

export function signPaytm(data: string, merchantKey: string, salt?: string): string {
  const usedSalt = salt ?? randomBytes(3).toString('base64');
  const cipher = createCipheriv('aes-128-cbc', merchantKey, IV);
  return cipher.update(digest(data, usedSalt), 'binary', 'base64') + cipher.final('base64');
}

export function verifyPaytm(data: string, merchantKey: string, signature: unknown): boolean {
  if (typeof signature !== 'string' || signature.length === 0 || signature.length > 512) return false;
  try {
    const decipher = createDecipheriv('aes-128-cbc', merchantKey, IV);
    const plain = decipher.update(signature, 'base64', 'binary') + decipher.final('binary');
    if (plain.length !== 64 + SALT_LENGTH) return false;
    const expected = digest(data, plain.slice(-SALT_LENGTH));
    const a = Buffer.from(plain, 'binary');
    const b = Buffer.from(expected, 'binary');
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}
