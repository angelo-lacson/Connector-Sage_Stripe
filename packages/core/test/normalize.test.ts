import { describe, expect, it } from 'vitest';

import { buildArInvoiceJournal } from '../src/je-builder/ar-invoice.js';
import {
  AUTOHUB_INVOICE_TIMEZONE,
  EXCLUDED_CUSTOMER_ID,
  NormalizeError,
  amountIsGross,
  amountIsNet,
  dateInTimeZone,
  invoiceDateOfUtc,
  normalizeStripeInvoice,
  postEveryStatus,
  postPaidAndOpenOnly,
  type NormalizeConfig,
  type StripeInvoice,
} from '../src/normalize/stripe-invoice.js';
import { ERO_AUTOHUB_PROFILE } from '../src/types.js';

const ITEM_MAP = new Map([
  ['price_castle007', 'PR-007'],
  ['prod_general', 'PR-008'],
]);

const UTC_CONFIG: NormalizeConfig = {
  itemMap: ITEM_MAP,
  amountDerivation: amountIsNet,
  invoiceDateOf: invoiceDateOfUtc,
  invoiceStatusRule: postEveryStatus,
};

/** Castle Mazda-shaped invoice: 950 + 445 = 1395 under option A. */
function invoice(overrides: Partial<StripeInvoice> = {}): StripeInvoice {
  return {
    id: 'in_test1',
    customer: 'cus_SH9CoQSncoMm6I',
    customer_name: 'Castle Mazda Downers Grove',
    created: Date.UTC(2025, 11, 29, 15, 0, 0) / 1000,
    currency: 'usd',
    lines: {
      data: [
        {
          id: 'il_1',
          amount: 95000,
          currency: 'usd',
          discount_amounts: [{ amount: 44500 }],
          price: { id: 'price_castle007', product: 'prod_castle007' },
        },
      ],
    },
    ...overrides,
  };
}

describe('normalizeStripeInvoice', () => {
  it('maps a discounted line under option A (amount is net)', () => {
    const [input] = normalizeStripeInvoice(invoice(), UTC_CONFIG);
    expect(input).toEqual({
      stripeInvoiceId: 'in_test1',
      stripeLineId: 'il_1',
      customerId: 'cus_SH9CoQSncoMm6I',
      customerName: 'Castle Mazda Downers Grove',
      itemCode: 'PR-007',
      invoiceDate: '2025-12-29',
      grossCents: 139500,
      discountCents: 44500,
    });
  });

  it('maps the same line under option B (amount is gross)', () => {
    const [input] = normalizeStripeInvoice(invoice(), { ...UTC_CONFIG, amountDerivation: amountIsGross });
    expect(input).toMatchObject({ grossCents: 95000, discountCents: 44500 });
  });

  it('options A and B disagree exactly when a discount exists — Q2 cannot hide', () => {
    expect(amountIsNet(95000, 44500)).not.toEqual(amountIsGross(95000, 44500));
    expect(amountIsNet(95000, 0)).toEqual(amountIsGross(95000, 0));
  });

  it('feeds the JE builder a balanced entry end-to-end', () => {
    const inputs = normalizeStripeInvoice(invoice(), UTC_CONFIG);
    const lines = buildArInvoiceJournal(inputs, {
      postingDate: '2025-12-31',
      description: 'JE to Record AR Stripe invoice Dec 29 to 31',
      tenant: ERO_AUTOHUB_PROFILE,
    });
    expect(lines).toHaveLength(3);
    expect(lines.map((l) => [l.accountNo, l.debitCents, l.creditCents])).toEqual([
      ['11001', 95000, null],
      ['23000', 44500, null],
      ['23000', null, 139500],
    ]);
  });

  it('falls back from price ID to product ID for item mapping', () => {
    const inv = invoice({
      lines: {
        data: [
          {
            id: 'il_2',
            amount: 100000,
            currency: 'usd',
            price: { id: 'price_unknown', product: 'prod_general' },
          },
        ],
      },
    });
    expect(normalizeStripeInvoice(inv, UTC_CONFIG)[0]).toMatchObject({
      itemCode: 'PR-008',
      grossCents: 100000,
      discountCents: 0,
    });
  });

  it('returns [] for the excluded customer (Q6) and honors overrides', () => {
    const inv = invoice({ customer: EXCLUDED_CUSTOMER_ID });
    expect(normalizeStripeInvoice(inv, UTC_CONFIG)).toEqual([]);

    const override = { ...UTC_CONFIG, excludedCustomerIds: new Set(['cus_SH9CoQSncoMm6I']) };
    expect(normalizeStripeInvoice(invoice(), override)).toEqual([]);
    expect(normalizeStripeInvoice(inv, override)).toHaveLength(1);
  });

  it.each([
    ['unmapped item', invoice({ lines: { data: [{ id: 'il_x', amount: 100, currency: 'usd', price: { id: 'price_nope', product: 'prod_nope' } }] } }), 'NORM_UNMAPPED_ITEM'],
    ['missing price object', invoice({ lines: { data: [{ id: 'il_x', amount: 100, currency: 'usd' }] } }), 'NORM_UNMAPPED_ITEM'],
    ['non-USD invoice', invoice({ currency: 'eur' }), 'NORM_UNSUPPORTED_CURRENCY'],
    ['non-USD line', invoice({ lines: { data: [{ id: 'il_x', amount: 100, currency: 'cad', price: { id: 'price_castle007', product: 'p' } }] } }), 'NORM_UNSUPPORTED_CURRENCY'],
    ['credit line with a discount', invoice({ lines: { data: [{ id: 'il_x', amount: -95000, currency: 'usd', discount_amounts: [{ amount: 100 }], price: { id: 'price_castle007', product: 'p' } }] } }), 'NORM_NEGATIVE_AMOUNT'],
    ['negative discount entry hidden by a positive sum', invoice({ lines: { data: [{ id: 'il_x', amount: 95000, currency: 'usd', discount_amounts: [{ amount: -500 }, { amount: 600 }], price: { id: 'price_castle007', product: 'p' } }] } }), 'NORM_NEGATIVE_AMOUNT'],
    ['non-integer cents', invoice({ lines: { data: [{ id: 'il_x', amount: 950.5, currency: 'usd', price: { id: 'price_castle007', product: 'p' } }] } }), 'NORM_INVALID_AMOUNT'],
    ['missing customer', invoice({ customer: '' }), 'NORM_MISSING_FIELD'],
  ])('rejects %s', (_label, inv, code) => {
    try {
      normalizeStripeInvoice(inv, UTC_CONFIG);
      expect.unreachable('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(NormalizeError);
      expect((e as NormalizeError).code).toBe(code);
    }
  });

  it('uses defaultItemCode when a line has no mapped price or product', () => {
    const inv = invoice({
      lines: { data: [{ id: 'il_x', amount: 100, currency: 'usd' }] },
    });
    expect(() => normalizeStripeInvoice(inv, UTC_CONFIG)).toThrow(NormalizeError);
    const lines = normalizeStripeInvoice(inv, { ...UTC_CONFIG, defaultItemCode: 'PR-007' });
    expect(lines[0]?.itemCode).toBe('PR-007');
  });

  it('passes a credit line through as negative cents (Q7, same customer)', () => {
    const inv = invoice({
      lines: {
        data: [
          {
            id: 'il_credit',
            amount: -5000,
            currency: 'usd',
            price: { id: 'price_castle007', product: 'p' },
          },
        ],
      },
    });
    const [input] = normalizeStripeInvoice(inv, UTC_CONFIG);
    expect(input?.grossCents).toBe(-5000);
    expect(input?.discountCents).toBe(0);
  });

  it('accepts an invoice whose totals reconcile (the workings-workbook d check)', () => {
    const inv = invoice({ subtotal: 139500, total: 95000 }); // 139500 − 44500 = 95000
    expect(normalizeStripeInvoice(inv, UTC_CONFIG)).toHaveLength(1);
  });

  it('rejects the December anomaly shape: subtotal − discounts ≠ total', () => {
    // Modeled on in_1ScX2UFBnshP8GMFDPYOXYnW: subtotal 800, discount 700, total 800.
    const inv = invoice({
      subtotal: 80000,
      total: 80000,
      lines: {
        data: [
          {
            id: 'il_1',
            amount: 80000,
            currency: 'usd',
            discount_amounts: [{ amount: 70000 }],
            price: { id: 'price_castle007', product: 'prod_castle007' },
          },
        ],
      },
    });
    try {
      normalizeStripeInvoice(inv, UTC_CONFIG);
      expect.unreachable('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(NormalizeError);
      expect((e as NormalizeError).code).toBe('NORM_INCONSISTENT_INVOICE');
    }
  });

  it('skips the consistency check when the invoice carries no totals', () => {
    expect(normalizeStripeInvoice(invoice(), UTC_CONFIG)).toHaveLength(1);
  });

  it('rejects a bad invoiceDateOf result rather than passing it downstream', () => {
    const bad = { ...UTC_CONFIG, invoiceDateOf: () => '12/29/2025' };
    expect(() => normalizeStripeInvoice(invoice(), bad)).toThrow(NormalizeError);
  });
});

describe('invoice status rule (Q13, unresolved)', () => {
  const withStatus = (status: string) => invoice({ status });

  it('postEveryStatus reproduces the legacy file, voided and draft included', () => {
    const cfg = { ...UTC_CONFIG, invoiceStatusRule: postEveryStatus };
    for (const status of ['paid', 'open', 'void', 'draft', 'uncollectible']) {
      expect(normalizeStripeInvoice(withStatus(status), cfg), status).toHaveLength(1);
    }
  });

  it('postPaidAndOpenOnly drops voided, draft and uncollectible invoices', () => {
    const cfg = { ...UTC_CONFIG, invoiceStatusRule: postPaidAndOpenOnly };
    expect(normalizeStripeInvoice(withStatus('paid'), cfg)).toHaveLength(1);
    expect(normalizeStripeInvoice(withStatus('open'), cfg)).toHaveLength(1);
    for (const status of ['void', 'draft', 'uncollectible']) {
      expect(normalizeStripeInvoice(withStatus(status), cfg), status).toEqual([]);
    }
  });

  it('the two rules disagree exactly on the statuses Q13 is about', () => {
    // If they ever stop disagreeing, Q13 has silently stopped mattering.
    for (const status of ['void', 'draft']) {
      expect(postEveryStatus(status)).not.toBe(postPaidAndOpenOnly(status));
    }
    for (const status of ['paid', 'open']) {
      expect(postEveryStatus(status)).toBe(postPaidAndOpenOnly(status));
    }
  });

  it('an invoice with no status is left to the rule, not assumed valid', () => {
    expect(normalizeStripeInvoice(invoice(), { ...UTC_CONFIG, invoiceStatusRule: postEveryStatus })).toHaveLength(1);
    expect(normalizeStripeInvoice(invoice(), { ...UTC_CONFIG, invoiceStatusRule: postPaidAndOpenOnly })).toEqual([]);
  });

  it('maps catalog ids from pricing.price_details when price is omitted (2024+ invoices API)', () => {
    const modern = invoice({
      lines: {
        data: [
          {
            id: 'il_modern',
            amount: 50000,
            currency: 'usd',
            pricing: { price_details: { price: 'price_castle007', product: 'prod_unused' } },
          },
        ],
      },
    });
    const [input] = normalizeStripeInvoice(modern, UTC_CONFIG);
    expect(input).toMatchObject({ stripeLineId: 'il_modern', itemCode: 'PR-007', grossCents: 50000 });
  });
});

describe('invoice date timezone (Q1, ruled UTC on 3 Aug 2026)', () => {
  const lateNight = Date.UTC(2026, 0, 1, 2, 0, 0) / 1000; // 2026-01-01T02:00Z

  it('invoiceDateOfUtc reads created in UTC', () => {
    expect(AUTOHUB_INVOICE_TIMEZONE).toBe('UTC');
    expect(invoiceDateOfUtc(lateNight)).toBe('2026-01-01');
    expect(invoiceDateOfUtc(lateNight)).toBe(dateInTimeZone(lateNight, 'UTC'));
  });

  it('records what the ruling decided against: the same instant is 2025-12-31 in Chicago', () => {
    // Kept as a regression guard. This invoice posts in January week 1 under
    // the UTC ruling; under an account-timezone reading it would have fallen
    // into the December month-end batch instead.
    expect(dateInTimeZone(lateNight, 'America/Chicago')).toBe('2025-12-31');
  });

  it('a late-evening December invoice lands in the December month-end batch under UTC', () => {
    // 2025-12-31T22:44Z — the shape of the last invoices in the Dec-2025 export.
    expect(invoiceDateOfUtc(Date.UTC(2025, 11, 31, 22, 44) / 1000)).toBe('2025-12-31');
  });
});
