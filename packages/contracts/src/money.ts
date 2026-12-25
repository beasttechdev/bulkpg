/**
 * Monetary arithmetic utilities using integer paise (BigInt).
 * Zero binary floating-point arithmetic is used anywhere.
 */

export const MAX_ORDER_AMOUNT_PAISE = 100_000_000n; // INR 10,00,000.00
export const MIN_ORDER_AMOUNT_PAISE = 1n; // INR 0.01

const STRICT_DECIMAL_RE = /^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/;

export class InvalidAmountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidAmountError';
  }
}

/**
 * Parses a decimal INR string (up to 2 decimal places) strictly into integer paise.
 * Rejects whitespace, signs, scientific notation, NaN, zero, negative, or > 2 decimals.
 */
export function parseAmountToPaise(input: string): bigint {
  if (typeof input !== 'string' || input.length === 0) {
    throw new InvalidAmountError('Amount is required');
  }
  if (!STRICT_DECIMAL_RE.test(input)) {
    throw new InvalidAmountError(
      'Amount must be a positive decimal with at most 2 decimal places and no whitespace',
    );
  }
  const parts = input.split('.');
  const wholePart = parts[0] ?? '0';
  const fracPart = (parts[1] ?? '').padEnd(2, '0');
  const paise = BigInt(wholePart) * 100n + BigInt(fracPart);

  if (paise < MIN_ORDER_AMOUNT_PAISE) {
    throw new InvalidAmountError('Amount must be greater than zero');
  }
  if (paise > MAX_ORDER_AMOUNT_PAISE) {
    throw new InvalidAmountError('Amount exceeds maximum allowed transaction limit');
  }
  return paise;
}

/**
 * Formats integer paise to a clean decimal string without unnecessary trailing zeros.
 * Examples:
 *  100n -> "1"
 *  150n -> "1.5"
 *  105n -> "1.05"
 *  123400n -> "1234"
 */
export function formatPaiseToDecimal(paise: bigint): string {
  const negative = paise < 0n;
  const abs = negative ? -paise : paise;
  const whole = abs / 100n;
  const rem = abs % 100n;
  const prefix = negative ? '-' : '';

  if (rem === 0n) {
    return `${prefix}${whole.toString()}`;
  }
  const frac = rem.toString().padStart(2, '0').replace(/0+$/, '');
  return `${prefix}${whole.toString()}.${frac}`;
}

/**
 * Formats integer paise to fixed 2-decimal display string (e.g., "123.40") for UI.
 */
export function formatPaiseToFixed(paise: bigint): string {
  const negative = paise < 0n;
  const abs = negative ? -paise : paise;
  const whole = abs / 100n;
  const rem = abs % 100n;
  return `${negative ? '-' : ''}${whole.toString()}.${rem.toString().padStart(2, '0')}`;
}
