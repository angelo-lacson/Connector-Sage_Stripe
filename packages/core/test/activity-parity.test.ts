/**
 * The activity entry's acceptance gate — the sibling of `parity.test.ts`.
 *
 * The AR entry has been checked line-by-line against finance's own December
 * upload file since August. The activity entry never had an equivalent: it was
 * exercised only against a July 2026 balance-history export whose own README
 * records the account provenance as unconfirmed. That was the weakest evidence
 * in the project.
 *
 * `fixtures/itemized-activity-dec-2025-utc.csv` closes it. The rows come from
 * the `Itemized_balance_change_from_ac` tab of finance's Dec-2025 workings
 * workbook — the same workbook whose `Consero entries` tab states the three
 * control totals asserted below. So this test reproduces finance's own ME JE
 * from the raw report they built it from.
 *
 * It is also what caught the `fee` / `stripe_fee` category-name bug: the two
 * Stripe reports name the same thing differently, and recognising only the
 * balance-history spelling dropped $10,297.00 of fees while overstating the
 * Stripe wallet by exactly that much. Skipped rows are silent — only a total
 * checked against a known answer finds that.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { buildActivityJournal } from '../src/je-builder/activity.js';
import { parseItemizedActivityCsv } from '../src/normalize/activity-report.js';
import { ERO_AUTOHUB_PROFILE } from '../src/types.js';

const csv = readFileSync(
  fileURLToPath(new URL('../../../fixtures/itemized-activity-dec-2025-utc.csv', import.meta.url)),
  'utf8',
);

/** From the `Consero entries` tab, December 2025. */
const CONTROL = {
  /** Cr 11001 — "Payment & Refunds before Fee" / Stripe's activity before fees. */
  activityBeforeFeesCents: 119_551_466,
  /** Dr 67010 — card processing fees plus Stripe's own platform fees. */
  feesCents: 1_968_434,
  /** Dr 10022 — "Net Change in Balance". */
  netIntoWalletCents: 117_583_032,
};

describe('activity entry vs the December workbook', () => {
  const settlements = parseItemizedActivityCsv(csv);
  const lines = buildActivityJournal(settlements, {
    postingDate: '2025-12-31',
    description: 'JE to Record Stripe activity Dec 2025',
    tenant: ERO_AUTOHUB_PROFILE,
  });

  const sumOn = (account: string, side: 'debit' | 'credit'): number =>
    lines
      .filter((line) => line.accountNo === account)
      .reduce(
        (total, line) =>
          total + (side === 'debit' ? (line.debitCents ?? 0) : (line.creditCents ?? 0)),
        0,
      );

  it('credits 11001 with Stripe activity before fees', () => {
    expect(sumOn(ERO_AUTOHUB_PROFILE.arAccount, 'credit')).toBe(CONTROL.activityBeforeFeesCents);
  });

  it('debits 67010 with the fees — card processing AND Stripe platform fees', () => {
    // The half that was silently missing: 93,873.34 of card fees is only the
    // card side. Stripe's own billing, Sigma and paper-check fees make up the
    // remaining 10,297.00, and they arrive as their own rows.
    expect(sumOn(ERO_AUTOHUB_PROFILE.feeAccount, 'debit')).toBe(CONTROL.feesCents);
  });

  it('debits 10022 with the net change in the Stripe balance', () => {
    const debits = sumOn(ERO_AUTOHUB_PROFILE.stripeBalanceAccount, 'debit');
    const credits = sumOn(ERO_AUTOHUB_PROFILE.stripeBalanceAccount, 'credit');
    expect(debits - credits).toBe(CONTROL.netIntoWalletCents);
  });

  it('balances, and the three totals reconcile to each other', () => {
    const debits = lines.reduce((n, line) => n + (line.debitCents ?? 0), 0);
    const credits = lines.reduce((n, line) => n + (line.creditCents ?? 0), 0);
    expect(debits).toBe(credits);
    // gross = fees + net, which is the identity the Stripe balance summary states.
    expect(CONTROL.feesCents + CONTROL.netIntoWalletCents).toBe(CONTROL.activityBeforeFeesCents);
  });

  it('carries a customer on every settlement that clears a receivable', () => {
    // The activity entry is recorded at customer level (no item). Fee rows are
    // Stripe's own and correctly have none.
    const clearing = settlements.filter((row) => row.grossCents !== 0);
    expect(clearing.length).toBeGreaterThan(0);
    expect(clearing.every((row) => row.customerId !== '')).toBe(true);
  });

  it('gives fee rows no receivable leg, so no customer is credited for them', () => {
    const feeRows = settlements.filter((row) => row.category === 'fee');
    expect(feeRows).toHaveLength(58);
    expect(feeRows.every((row) => row.grossCents === 0)).toBe(true);
    expect(feeRows.reduce((n, row) => n + row.feeCents, 0)).toBe(1_029_700);
  });
});
