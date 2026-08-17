import { describe, expect, it } from 'vitest';

import { EXCLUDED_CUSTOMER_ID } from '../src/normalize/stripe-invoice.js';
import {
  parseItemizedActivityCsv,
  settlementsFromCharges,
  withoutActivityCustomers,
} from '../src/normalize/activity-report.js';
import { parseBalanceSummaryCsv } from '../src/normalize/balance-summary.js';
import { balanceResidualCents } from '../src/types.js';

const ITEMIZED = `balance_transaction_id,created_utc,reporting_category,customer_id,gross,fee,net,currency
txn_charge,2026-08-16 12:00:00,charge,cus_abc,10.00,0.59,9.41,usd
txn_fee,2026-08-16 12:01:00,stripe_fee,,0.00,2.00,-2.00,usd
txn_payout,2026-08-16 12:02:00,payout,,-50.00,0.00,-50.00,usd
txn_refund,2026-08-16 12:03:00,refund,cus_abc,-5.00,-0.15,-4.85,usd
txn_dummy,2026-08-16 12:04:00,payment,${EXCLUDED_CUSTOMER_ID},100.00,3.20,96.80,usd
`;

describe('parseItemizedActivityCsv', () => {
  it('keeps charge/payment/refund/stripe_fee and drops payouts', () => {
    const rows = parseItemizedActivityCsv(ITEMIZED);
    expect(rows.map((r) => r.balanceTransactionId)).toEqual([
      'txn_charge',
      'txn_fee',
      'txn_refund',
      'txn_dummy',
    ]);
    expect(rows[0]).toMatchObject({
      customerId: 'cus_abc',
      grossCents: 1000,
      feeCents: 59,
      createdDate: '2026-08-16',
    });
    expect(rows[1]).toMatchObject({ customerId: '', grossCents: 0, feeCents: 200 });
    expect(rows[2]).toMatchObject({ grossCents: -500, feeCents: -15 });
  });

  it('includes the dummy AR customer — Q6 excludes it from GL-AR only', () => {
    const dummy = parseItemizedActivityCsv(ITEMIZED).find((r) => r.customerId === EXCLUDED_CUSTOMER_ID);
    expect(dummy?.grossCents).toBe(10000);
  });

  it('drops named customers from activity and keeps stripe_fee rows', () => {
    const rows = withoutActivityCustomers(parseItemizedActivityCsv(ITEMIZED), new Set(['cus_abc']));
    expect(rows.map((r) => r.balanceTransactionId)).toEqual(['txn_fee', 'txn_dummy']);
  });

  it('parses thousands separators', () => {
    const csv = `reporting_category,balance_transaction_id,gross,fee,net
charge,txn_1,"1,195,514.66","19,684.34","1,175,830.32"
`;
    const [row] = parseItemizedActivityCsv(csv);
    expect(row).toMatchObject({ grossCents: 119551466, feeCents: 1968434 });
  });
});

describe('settlementsFromCharges', () => {
  it('maps a succeeded charge and a refund onto activity rows', () => {
    const rows = settlementsFromCharges([
      {
        id: 'ch_1',
        eventType: 'charge.succeeded',
        created: 1,
        customerId: 'cus_a',
        customerName: 'A',
        grossCents: 1000,
        feeCents: 59,
        balanceTransactionId: 'txn_1',
        createdDate: '2026-08-16',
      },
      {
        id: 'ch_1',
        eventType: 'charge.refunded',
        created: 2,
        customerId: 'cus_a',
        customerName: 'A',
        grossCents: -500,
        feeCents: -15,
        balanceTransactionId: 'txn_2',
        createdDate: '2026-08-16',
      },
    ]);
    expect(rows.map((r) => r.category)).toEqual(['charge', 'refund']);
    expect(rows[1]?.balanceTransactionId).toBe('txn_2');
  });
});

describe('parseBalanceSummaryCsv', () => {
  it('reads the four identity rows with signed payouts', () => {
    const csv = `category,currency,description,net_amount
starting_balance,usd,Starting balance (2025-12-01),77563.74
activity,usd,Activity,1175830.32
payouts,usd,Total payouts,-1165924.03
ending_balance,usd,Ending balance (2025-12-31),87470.03
`;
    const summary = parseBalanceSummaryCsv(csv);
    expect(summary).toEqual({
      startingBalanceCents: 7756374,
      activityCents: 117583032,
      payoutsCents: -116592403,
      endingBalanceCents: 8747003,
    });
    // Dec workbook identity: 77563.74 + 1175830.32 - 1165924.03 = 87470.03
    expect(balanceResidualCents(summary)).toBe(0);
  });
});
