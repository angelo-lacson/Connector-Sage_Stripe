/**
 * Map a Mercury transaction JSON row to a deposit. Credits only (`amount` > 0,
 * `status` sent or pending). Pending is included so sandbox ACH credits can
 * match before they settle. Amounts arrive as JSON numbers; convert via a
 * 2-decimal string so we never multiply floats as money.
 */

import { parseAmountToCents, type MercuryDeposit } from '@stripe-sage/core';

const OK_STATUS = new Set(['sent', 'pending']);

export function postedDateUtc(iso: string): string | undefined {
  const trimmed = iso.trim();
  if (trimmed === '' || trimmed.startsWith('0001-')) return undefined;
  const day = trimmed.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return undefined;
  return day;
}

export function mercuryAmountToCents(amount: unknown): number | undefined {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return undefined;
  try {
    const cents = parseAmountToCents(amount.toFixed(2));
    return cents > 0 ? cents : undefined;
  } catch {
    return undefined;
  }
}

export function counterpartyOf(row: Record<string, unknown>): string {
  const name = row['counterpartyName'];
  if (typeof name === 'string' && name.trim() !== '') return name.trim();
  const nick = row['counterpartyNickname'];
  if (typeof nick === 'string' && nick.trim() !== '') return nick.trim();
  const desc = row['bankDescription'];
  if (typeof desc === 'string' && desc.trim() !== '') return desc.trim();
  return '';
}

/** `undefined` when the row is not a posted incoming credit. */
export function toMercuryDeposit(row: unknown): MercuryDeposit | undefined {
  if (typeof row !== 'object' || row === null) return undefined;
  const rec = row as Record<string, unknown>;
  const status = rec['status'];
  if (typeof status !== 'string' || !OK_STATUS.has(status)) return undefined;
  const id = rec['id'];
  if (typeof id !== 'string' || id.trim() === '') return undefined;
  const amountCents = mercuryAmountToCents(rec['amount']);
  if (amountCents === undefined) return undefined;
  const postedRaw = rec['postedAt'] ?? rec['createdAt'];
  if (typeof postedRaw !== 'string') return undefined;
  const postedDate = postedDateUtc(postedRaw);
  if (postedDate === undefined) return undefined;
  return {
    depositId: id.trim(),
    amountCents,
    postedDate,
    counterparty: counterpartyOf(rec),
  };
}
