import { describe, expect, it } from 'vitest';
import { sageOriginKey, type StripeInvoice } from '../src/normalize/stripe-invoice.js';

const base: StripeInvoice = {
  id: 'in_1U6oerFTvObj5mNplhNhxrlr',
  customer: 'cus_V4236UthgoMmrv',
  created: 1_787_266_064,
  currency: 'usd',
  total: 1_200_100,
  lines: { data: [] },
};

describe('sageOriginKey — the other half of the loop guard', () => {
  // 21 Aug 2026: Sage 1204 was made by hand, Leg B created this Stripe invoice
  // from it, and Leg A replicated it straight back as Sage 1205. Two invoices
  // for one receivable, INV-01148 and INV-01149, $12,001.00 each.
  it('recognises an invoice Leg B created from a Sage invoice', () => {
    expect(sageOriginKey({ ...base, metadata: { sage_invoice_id: '1204' } })).toBe('1204');
  });

  it('leaves a genuine Stripe-origin invoice alone', () => {
    expect(sageOriginKey(base)).toBeUndefined();
    expect(sageOriginKey({ ...base, metadata: { customer_name: 'AutoHub Test' } })).toBeUndefined();
  });

  // Guarding on a blank marker would strand every real Stripe invoice that
  // happens to carry an empty metadata key.
  it('treats blank and whitespace as no marker', () => {
    expect(sageOriginKey({ ...base, metadata: { sage_invoice_id: '' } })).toBeUndefined();
    expect(sageOriginKey({ ...base, metadata: { sage_invoice_id: '   ' } })).toBeUndefined();
  });
});
