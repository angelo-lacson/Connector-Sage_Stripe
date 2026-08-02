/**
 * Money is always integer cents inside the connector. Conversion happens once,
 * at the Intacct post boundary (research.md DD-5).
 *
 * Parsing is string-based on purpose: `Math.round(parseFloat('1121.1') * 100)`
 * happens to work, but float multiplication on money is not a habit worth having
 * in a general-ledger codebase.
 */

export class MoneyParseError extends Error {
  override readonly name = 'MoneyParseError';
  constructor(readonly raw: string) {
    super(`Not a valid amount: ${JSON.stringify(raw)}`);
  }
}

const AMOUNT = /^(-?)(\d+)(?:\.(\d{1,2}))?$/;

/** `"1121.1"` -> `112110`. Accepts 0-2 decimal places. Exact, no float math. */
export function parseAmountToCents(raw: string): number {
  const s = raw.trim();
  const m = AMOUNT.exec(s);
  if (!m) throw new MoneyParseError(raw);
  const sign = m[1] === '-' ? -1 : 1;
  const whole = Number(m[2]);
  const cents = Number((m[3] ?? '').padEnd(2, '0'));
  return sign * (whole * 100 + cents);
}

/** `112110` -> `"1121.10"`. Display/debug only — comparisons use cents. */
export function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/**
 * Split a gross amount into (net, discount) from a rate, guaranteeing
 * `net + discount === gross` exactly.
 *
 * Not needed on the normal path: Stripe reports both line amount and
 * `discount_amounts` as integer cents already, so the connector should carry
 * those through rather than re-deriving them. This exists for the case where a
 * rate is the only input, and it is the shape the Dec-2025 template implies
 * (e.g. 86667 + 13333 === 100000).
 */
export function allocateDiscount(
  grossCents: number,
  discountRate: number,
): { netCents: number; discountCents: number } {
  if (!Number.isInteger(grossCents)) {
    throw new RangeError(`grossCents must be an integer: ${grossCents}`);
  }
  if (discountRate < 0 || discountRate > 1) {
    throw new RangeError(`discountRate must be within [0, 1]: ${discountRate}`);
  }
  const discountCents = Math.round(grossCents * discountRate);
  return { netCents: grossCents - discountCents, discountCents };
}
