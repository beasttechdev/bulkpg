import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';

const DEFAULT_DEV_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function resolveMasterKeyBuffer(keyHex?: string): Buffer {
  const raw = keyHex ?? process.env.ENCRYPTION_KEY ?? DEFAULT_DEV_KEY;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, 'hex');
  }
  return createHash('sha256').update(raw, 'utf8').digest();
}

/**
 * Derives a cryptographic subkey isolated by environment and keyVersion using HKDF-SHA256.
 * Guarantees SANDBOX and LIVE secrets never share the same encryption key boundary.
 */
function deriveScopedKey(
  environment: 'SANDBOX' | 'LIVE',
  keyVersion: number,
  masterKeyHex?: string,
): Buffer {
  const master = resolveMasterKeyBuffer(masterKeyHex);
  const derived = hkdfSync(
    'sha256',
    master,
    Buffer.from(`payorch-vault:${environment}`, 'utf8'),
    Buffer.from(`v${keyVersion}`, 'utf8'),
    32,
  );
  return Buffer.from(derived);
}

export function encryptString(plaintext: string, keyHex?: string): string {
  const key = resolveMasterKeyBuffer(keyHex);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

export function decryptString(ciphertext: string, keyHex?: string): string {
  const parts = ciphertext.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted payload format');
  }
  const key = resolveMasterKeyBuffer(keyHex);
  const iv = Buffer.from(parts[1] ?? '', 'base64url');
  const tag = Buffer.from(parts[2] ?? '', 'base64url');
  const data = Buffer.from(parts[3] ?? '', 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return decrypted.toString('utf8');
}

export function encryptScopedSecret(
  plaintext: string,
  environment: 'SANDBOX' | 'LIVE',
  keyVersion = 1,
  masterKeyHex?: string,
): string {
  const key = deriveScopedKey(environment, keyVersion, masterKeyHex);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const aad = Buffer.from(`${environment}:v${keyVersion}`, 'utf8');
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `vault1:${environment}:v${keyVersion}:${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

export function decryptScopedSecret(
  ciphertext: string,
  expectedEnvironment: 'SANDBOX' | 'LIVE',
  masterKeyHex?: string,
): string {
  // Backward-compatibility fallback for v1 records created in Phase 01
  if (ciphertext.startsWith('v1:')) {
    return decryptString(ciphertext, masterKeyHex);
  }
  const parts = ciphertext.split(':');
  if (parts.length !== 6 || parts[0] !== 'vault1') {
    throw new Error('Invalid vault secret envelope format');
  }
  const env = parts[1] as 'SANDBOX' | 'LIVE';
  if (env !== expectedEnvironment) {
    throw new Error('Environment key boundary violation: secret belongs to another environment');
  }
  const versionStr = parts[2] ?? 'v1';
  const keyVersion = Number(versionStr.replace(/^v/, ''));
  const key = deriveScopedKey(env, keyVersion, masterKeyHex);
  const iv = Buffer.from(parts[3] ?? '', 'base64url');
  const tag = Buffer.from(parts[4] ?? '', 'base64url');
  const data = Buffer.from(parts[5] ?? '', 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(`${env}:v${keyVersion}`, 'utf8'));
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return decrypted.toString('utf8');
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const salt = parts[1] ?? '';
  const expectedHex = parts[2] ?? '';
  const derived = scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(derived, expected);
}
