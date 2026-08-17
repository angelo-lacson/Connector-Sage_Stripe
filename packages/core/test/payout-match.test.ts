import { describe, expect, it } from 'vitest';

import { matchPayoutsToDeposits } from '../src/normalize/payout-match.js';
import type { MercuryDeposit, StripePayoutInput } from '../src/types.js';

function payout(id: string, cents: number, date: string): StripePayoutInput {
  return { payoutId: id, amountCents: cents, arrivalDate: date };
}

function deposit(id: string, cents: number, date: string, counterparty = 'STRIPE PAYOUT'): MercuryDeposit {
  return { depositId: id, amountCents: cents, postedDate: date, counterparty };
}

describe('matchPayoutsToDeposits', () => {
  it('matches equal amount, STRIPE counterparty, and date within 3 days', () => {
    const result = matchPayoutsToDeposits(
      [payout('po_1', 100, '2026-08-16')],
      [deposit('dep_1', 100, '2026-08-17')],
    );
    expect(result.matched).toHaveLength(1);
    expect(result.matched[0]).toMatchObject({
      payout: { payoutId: 'po_1' },
      deposit: { depositId: 'dep_1' },
    });
    expect(result.pendingMatch).toEqual([]);
  });

  it('leaves a payout pending_match when no deposit fits', () => {
    const result = matchPayoutsToDeposits(
      [payout('po_1', 100, '2026-08-16')],
      [deposit('dep_1', 200, '2026-08-16'), deposit('dep_2', 100, '2026-08-30')],
    );
    expect(result.matched).toEqual([]);
    expect(result.pendingMatch.map((row) => row.payoutId)).toEqual(['po_1']);
  });

  it('does not reuse a deposit for a second payout', () => {
    const result = matchPayoutsToDeposits(
      [payout('po_1', 100, '2026-08-16'), payout('po_2', 100, '2026-08-16')],
      [deposit('dep_1', 100, '2026-08-16')],
    );
    expect(result.matched).toHaveLength(1);
    expect(result.pendingMatch).toHaveLength(1);
  });

  it('ignores a Mercury row whose counterparty is not STRIPE', () => {
    const result = matchPayoutsToDeposits(
      [payout('po_1', 100, '2026-08-16')],
      [deposit('dep_1', 100, '2026-08-16', 'ACME CORP')],
    );
    expect(result.pendingMatch).toHaveLength(1);
  });
});
