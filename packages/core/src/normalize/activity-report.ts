/**
 * Stripe `balance_change_from_activity.itemized.7` → activity settlements.
 *
 * Amounts in the CSV are major units (docs: $10.00, not 1000 cents). Fees are
 * taken from the row, never a rate. Payouts are excluded — they belong to the
 * bank JE (step 6), not activity.
 *
 * Categories, from the Dec-2025 workings workbook:
 *   charge + payment + adjustment + refund  → Cr 11001 / Dr 67010 / Dr 10022
 *   stripe_fee                              → Dr 67010 / Cr 10022 (no AR, no item)
 */

import { csvField, parseCsvTable } from '../csv.js';
import { MoneyParseError, parseAmountToCents } from '../money.js';
import type { ActivitySettlementInput } from '../types.js';

export const ITEMIZED_REPORT_TYPE = 'balance_change_from_activity.itemized.7';

export const ITEMIZED_COLUMNS = [
  'balance_transaction_id',
  'created_utc',
  'reporting_category',
  'customer_id',
  'description',
  'gross',
  'fee',
  'net',
  'currency',
] as const;

/** Gross/AR categories. Refunds arrive as negatives and swap Dr/Cr in the builder. */
export const ACTIVITY_GROSS_CATEGORIES = new Set([
  'charge',
  'payment',
  'adjustment',
  'refund',
  'payment_refund',
  'payment_failure_refund',
]);

/**
 * Fee rows — Stripe's own charges, not a customer's.
 *
 * Two names because two reports use different vocabularies for the same thing:
 * `fee` in `balance_change_from_activity.itemized.7` (which this parser reads,
 * and which the worker requests), `stripe_fee` in the Dashboard balance-history
 * export. Recognising only `stripe_fee` silently dropped every fee row in the
 * December workbook — 58 rows, $10,297.00 — and overstated the Stripe wallet by
 * exactly that much, because an unrecognised category is skipped, not rejected.
 *
 * December composition, for what these actually are: Billing usage fees, Sigma
 * fees, and paper-check deposit fees. No customer and no invoice on any of them.
 */
export const ACTIVITY_FEE_CATEGORIES = new Set(['fee', 'stripe_fee']);

export class ActivityReportError extends Error {
  override readonly name = 'ActivityReportError';
  constructor(
    readonly code: 'ACTIVITY_BAD_CSV' | 'ACTIVITY_BAD_AMOUNT',
    message: string,
  ) {
    super(message);
  }
}

export function parseItemizedActivityCsv(csv: string): ActivitySettlementInput[] {
  const table = parseCsvTable(csv);
  if (table.headers.length === 0) {
    throw new ActivityReportError('ACTIVITY_BAD_CSV', 'itemized report is empty');
  }

  const settlements: ActivitySettlementInput[] = [];
  for (const [index, row] of table.rows.entries()) {
    const category = csvField(row, 'reporting_category', 'category').toLowerCase();
    if (!ACTIVITY_GROSS_CATEGORIES.has(category) && !ACTIVITY_FEE_CATEGORIES.has(category)) {
      continue;
    }

    const balanceTransactionId = csvField(row, 'balance_transaction_id', 'id');
    if (balanceTransactionId === '') {
      throw new ActivityReportError(
        'ACTIVITY_BAD_CSV',
        `row ${String(index + 2)}: missing balance_transaction_id`,
      );
    }

    const rawGross = reportAmountCents(csvField(row, 'gross'), index, 'gross');
    const rawFee = reportAmountCents(csvField(row, 'fee'), index, 'fee');
    const createdDate = isoDateFromReport(csvField(row, 'created_utc', 'created', 'available_on_utc', 'available_on'));

    // A fee row is Stripe billing us, so it clears no receivable. The itemized
    // report puts the amount in `gross` as a negative and leaves `fee` at zero;
    // the balance-history export puts it in `fee`. Normalise both to "no gross,
    // fee positive" so the builder emits Dr fees / Cr wallet and no AR leg —
    // taking `gross` at face value would credit AR for money no customer paid.
    const isFee = ACTIVITY_FEE_CATEGORIES.has(category);
    const grossCents = isFee ? 0 : rawGross;
    const feeCents = isFee && rawFee === 0 ? -rawGross : rawFee;

    settlements.push({
      balanceTransactionId,
      customerId: csvField(row, 'customer_id', 'customer'),
      customerName: csvField(row, 'customer_name', 'description'),
      category,
      createdDate,
      grossCents,
      feeCents,
    });
  }
  return settlements;
}

function reportAmountCents(raw: string, rowIndex: number, field: string): number {
  const trimmed = raw.replace(/,/g, '').trim();
  if (trimmed === '') return 0;
  try {
    return parseAmountToCents(trimmed);
  } catch (error) {
    if (error instanceof MoneyParseError) {
      throw new ActivityReportError(
        'ACTIVITY_BAD_AMOUNT',
        `row ${String(rowIndex + 2)}: ${field} ${JSON.stringify(raw)}`,
      );
    }
    throw error;
  }
}

/** `2026-08-16 12:00:00` / `2026-08-16` → `2026-08-16`. Empty stays empty. */
function isoDateFromReport(raw: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
  return m?.[1] ?? '';
}

/**
 * Charge/refund events that already have fee cents resolved (from an expanded
 * balance transaction or a GET). Core stays I/O-free; the worker fetches.
 */
export interface ChargeActivitySource {
  readonly id: string;
  readonly eventType: 'charge.succeeded' | 'charge.refunded';
  readonly created: number;
  readonly customerId: string;
  readonly customerName: string;
  readonly grossCents: number;
  readonly feeCents: number;
  readonly balanceTransactionId: string;
  readonly createdDate: string;
}

export function settlementsFromCharges(
  sources: readonly ChargeActivitySource[],
): ActivitySettlementInput[] {
  return sources.map((source) => ({
    balanceTransactionId: source.balanceTransactionId,
    customerId: source.customerId,
    customerName: source.customerName,
    category: source.eventType === 'charge.refunded' ? 'refund' : 'charge',
    createdDate: source.createdDate,
    grossCents: source.grossCents,
    feeCents: source.feeCents,
  }));
}

/** Drop named customers from activity. Empty-customer `stripe_fee` rows stay. */
export function withoutActivityCustomers(
  settlements: readonly ActivitySettlementInput[],
  excluded: ReadonlySet<string>,
): ActivitySettlementInput[] {
  if (excluded.size === 0) return [...settlements];
  return settlements.filter((row) => row.customerId === '' || !excluded.has(row.customerId));
}
