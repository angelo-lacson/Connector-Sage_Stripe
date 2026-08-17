/**
 * Assemble Stripe payout.paid rows and operator-seeded Mercury deposits
 * for one batch window.
 */

import {
  invoiceDateOfUtc,
  windowFor,
  type BatchWindow,
  type MercuryDeposit,
  type StripeInvoice,
  type StripePayoutInput,
  type EventStore,
} from '@stripe-sage/core';

export const PAYOUT_EVENT_WINDOW = 'stripe:payout.paid';
export const MERCURY_DEPOSIT_WINDOW = 'mercury:deposits';

export function payoutsForWindow(
  rows: readonly { readonly invoiceId: string; readonly invoice: StripeInvoice }[],
  window: BatchWindow,
): StripePayoutInput[] {
  const out: StripePayoutInput[] = [];
  for (const row of rows) {
    const parsed = parsePayout(row.invoiceId, row.invoice as unknown as Record<string, unknown>);
    if (parsed === undefined) continue;
    if (windowFor(parsed.arrivalDate).id !== window.id) continue;
    out.push(parsed);
  }
  return out;
}

export function depositsFromStore(
  rows: readonly { readonly invoiceId: string; readonly invoice: StripeInvoice }[],
): MercuryDeposit[] {
  const out: MercuryDeposit[] = [];
  for (const row of rows) {
    const parsed = parseDeposit(row.invoiceId, row.invoice as unknown as Record<string, unknown>);
    if (parsed !== undefined) out.push(parsed);
  }
  return out;
}

export async function loadPayoutsAndDeposits(
  store: EventStore,
  window: BatchWindow,
): Promise<{ readonly payouts: StripePayoutInput[]; readonly deposits: MercuryDeposit[] }> {
  const [payoutRows, depositRows] = await Promise.all([
    store.listForWindow(PAYOUT_EVENT_WINDOW),
    store.listForWindow(MERCURY_DEPOSIT_WINDOW),
  ]);
  return {
    payouts: payoutsForWindow(payoutRows, window),
    deposits: depositsFromStore(depositRows),
  };
}

function parsePayout(id: string, rec: Record<string, unknown>): StripePayoutInput | undefined {
  const payoutId = typeof rec['id'] === 'string' && rec['id'] !== '' ? rec['id'] : id;
  if (!payoutId.startsWith('po_')) return undefined;
  const amount = rec['amount'];
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0) return undefined;
  const arrival = rec['arrival_date'];
  const created = rec['created'];
  const epoch = typeof arrival === 'number' ? arrival : typeof created === 'number' ? created : undefined;
  if (epoch === undefined) return undefined;
  return { payoutId, amountCents: amount, arrivalDate: invoiceDateOfUtc(epoch) };
}

function parseDeposit(id: string, rec: Record<string, unknown>): MercuryDeposit | undefined {
  const depositId = typeof rec['id'] === 'string' && rec['id'] !== '' ? rec['id'] : id;
  if (depositId === '') return undefined;
  const amountCents = rec['amountCents'];
  const postedDate = rec['postedDate'];
  const counterparty = rec['counterparty'];
  if (typeof amountCents !== 'number' || !Number.isInteger(amountCents) || amountCents <= 0) return undefined;
  if (typeof postedDate !== 'string' || postedDate === '') return undefined;
  if (typeof counterparty !== 'string') return undefined;
  return { depositId, amountCents, postedDate, counterparty };
}
