/**
 * Stripe `balance.summary.2` (Dashboard "Balance summary") → control totals.
 *
 * CSV shape (summary.1 / summary.2):
 *   category, currency, description, net_amount
 *   category ∈ starting_balance | activity | payouts | ending_balance
 *
 * Amounts are major units, signed. Payouts typically leave as a negative.
 * Residual is `starting + activity + payouts − ending` (should be ~0).
 */

import { csvField, parseCsvTable } from '../csv.js';
import { MoneyParseError, parseAmountToCents } from '../money.js';
import type { BalanceSummary } from '../types.js';

export const BALANCE_SUMMARY_REPORT_TYPE = 'balance.summary.2';

const CATEGORIES = new Set(['starting_balance', 'activity', 'payouts', 'ending_balance']);

export class BalanceSummaryError extends Error {
  override readonly name = 'BalanceSummaryError';
  constructor(
    readonly code: 'BALANCE_BAD_CSV' | 'BALANCE_BAD_AMOUNT' | 'BALANCE_MISSING_CATEGORY',
    message: string,
  ) {
    super(message);
  }
}

export function parseBalanceSummaryCsv(csv: string): BalanceSummary {
  const table = parseCsvTable(csv);
  if (table.headers.length === 0) {
    throw new BalanceSummaryError('BALANCE_BAD_CSV', 'balance summary is empty');
  }

  const byCategory: Partial<Record<string, number>> = {};
  for (const [index, row] of table.rows.entries()) {
    const category = csvField(row, 'category', 'reporting_category').toLowerCase();
    if (!CATEGORIES.has(category)) continue;
    const raw = csvField(row, 'net_amount', 'net', 'amount');
    byCategory[category] = reportAmountCents(raw, index, category);
  }

  for (const needed of CATEGORIES) {
    if (byCategory[needed] === undefined) {
      throw new BalanceSummaryError(
        'BALANCE_MISSING_CATEGORY',
        `balance summary has no ${needed} row`,
      );
    }
  }

  return {
    startingBalanceCents: byCategory['starting_balance']!,
    activityCents: byCategory['activity']!,
    payoutsCents: byCategory['payouts']!,
    endingBalanceCents: byCategory['ending_balance']!,
  };
}

function reportAmountCents(raw: string, rowIndex: number, field: string): number {
  const trimmed = raw.replace(/,/g, '').trim();
  if (trimmed === '') return 0;
  try {
    return parseAmountToCents(trimmed);
  } catch (error) {
    if (error instanceof MoneyParseError) {
      throw new BalanceSummaryError(
        'BALANCE_BAD_AMOUNT',
        `row ${String(rowIndex + 2)}: ${field} ${JSON.stringify(raw)}`,
      );
    }
    throw error;
  }
}
