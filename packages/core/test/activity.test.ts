import { describe, expect, it } from 'vitest';

import { buildActivityJournal } from '../src/je-builder/activity.js';
import { EXCLUDED_CUSTOMER_ID } from '../src/normalize/stripe-invoice.js';
import { ERO_AUTOHUB_PROFILE, JeBuildError, type ActivitySettlementInput, type ArBatchContext } from '../src/types.js';

const ctx: ArBatchContext = {
  postingDate: '2026-08-16',
  description: 'JE to Record Stripe activity Aug 11 to 16',
  tenant: ERO_AUTOHUB_PROFILE,
};

function settlement(over: Partial<ActivitySettlementInput> = {}): ActivitySettlementInput {
  return {
    balanceTransactionId: 'txn_1',
    customerId: 'cus_abc',
    customerName: 'Castle Mazda',
    category: 'charge',
    createdDate: '2026-08-16',
    grossCents: 1000,
    feeCents: 59,
    ...over,
  };
}

describe('buildActivityJournal', () => {
  it('emits Cr 11001 gross / Dr 67010 fee / Dr 10022 net — and no item', () => {
    const lines = buildActivityJournal([settlement()], ctx);
    expect(lines.map((l) => [l.accountNo, l.debitCents, l.creditCents, l.itemCode, l.customerId])).toEqual([
      ['11001', null, 1000, '', 'cus_abc'],
      ['67010', 59, null, '', 'cus_abc'],
      ['10022', 941, null, '', 'cus_abc'],
    ]);
  });

  it('reproduces the December control totals as one settlement', () => {
    const lines = buildActivityJournal(
      [settlement({ grossCents: 119551466, feeCents: 1968434 })],
      ctx,
    );
    expect(lines.map((l) => [l.accountNo, l.debitCents, l.creditCents])).toEqual([
      ['11001', null, 119551466],
      ['67010', 1968434, null],
      ['10022', 117583032, null],
    ]);
  });

  it('omits a zero fee line', () => {
    const lines = buildActivityJournal([settlement({ feeCents: 0 })], ctx);
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => l.accountNo)).toEqual(['11001', '10022']);
  });

  it('stripe_fee with no customer is Dr 67010 / Cr 10022 only', () => {
    const lines = buildActivityJournal(
      [settlement({ category: 'stripe_fee', customerId: '', grossCents: 0, feeCents: 200 })],
      ctx,
    );
    expect(lines.map((l) => [l.accountNo, l.debitCents, l.creditCents, l.customerId])).toEqual([
      ['67010', 200, null, ''],
      ['10022', null, 200, ''],
    ]);
  });

  it('swaps Dr/Cr on a refund', () => {
    const lines = buildActivityJournal(
      [settlement({ category: 'refund', grossCents: -500, feeCents: -15 })],
      ctx,
    );
    expect(lines.map((l) => [l.accountNo, l.debitCents, l.creditCents])).toEqual([
      ['11001', 500, null],
      ['67010', null, 15],
      ['10022', null, 485],
    ]);
  });

  it('includes the dummy AR customer', () => {
    const lines = buildActivityJournal(
      [settlement({ customerId: EXCLUDED_CUSTOMER_ID, grossCents: 10000, feeCents: 0 })],
      ctx,
    );
    expect(lines[0]?.customerId).toBe(EXCLUDED_CUSTOMER_ID);
  });

  it('groups by account block across settlements', () => {
    const lines = buildActivityJournal(
      [settlement({ balanceTransactionId: 'txn_a' }), settlement({ balanceTransactionId: 'txn_b', customerId: 'cus_b' })],
      ctx,
    );
    expect(lines.map((l) => `${l.accountNo}${l.debitCents !== null ? 'Dr' : 'Cr'}`)).toEqual([
      '11001Cr',
      '11001Cr',
      '67010Dr',
      '67010Dr',
      '10022Dr',
      '10022Dr',
    ]);
  });

  it('rejects a balance transaction id that would break the ledger key', () => {
    expect(() => buildActivityJournal([settlement({ balanceTransactionId: 'txn#bad' })], ctx)).toThrow(JeBuildError);
  });
});
