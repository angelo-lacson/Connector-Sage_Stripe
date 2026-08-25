import { describe, expect, it } from 'vitest';

import {
  arSubledgerGrossAndDiscountCents,
  arSubledgerTotalCents,
  buildArSubledgerInvoice,
} from '../src/je-builder/ar-subledger.js';
import { ERO_AUTOHUB_PROFILE, type ArInvoiceLineInput } from '../src/types.js';

const line = (over: Partial<ArInvoiceLineInput> = {}): ArInvoiceLineInput => ({
  stripeInvoiceId: 'in_test',
  stripeLineId: 'il_1',
  customerId: 'cus_1',
  customerName: 'Castle Mazda',
  invoiceDate: '2025-12-31',
  itemCode: 'PR-007',
  grossCents: 139_500,
  discountCents: 44_500,
  ...over,
});

const ctx = (discountAccount?: string) => ({
  tenant: ERO_AUTOHUB_PROFILE,
  dueDate: '2026-01-30',
  description: 'Stripe invoice in_test',
  ...(discountAccount !== undefined ? { discountAccount } : {}),
});

describe('discounts as separate lines', () => {
  it('nets into one line when no discount account is configured', () => {
    const draft = buildArSubledgerInvoice([line()], ctx());
    expect(draft.lines).toHaveLength(1);
    expect(draft.lines[0]!.amountCents).toBe(95_000);
    expect(draft.lines[0]!.kind).toBe('revenue');
    expect(draft.lines[0]!.glAccount).toBeUndefined();
  });

  it('splits into revenue at gross and a negative discount line', () => {
    const draft = buildArSubledgerInvoice([line()], ctx('61000'));
    expect(draft.lines).toHaveLength(2);

    const [revenue, discount] = draft.lines;
    expect(revenue!.amountCents).toBe(139_500);
    expect(revenue!.itemCode).toBe('PR-007');
    expect(revenue!.kind).toBe('revenue');

    expect(discount!.amountCents).toBe(-44_500);
    expect(discount!.kind).toBe('discount');
    expect(discount!.glAccount).toBe('61000');
    // A discount is not a sale of anything. Carrying the revenue item would
    // double that item's units on every discounted line.
    expect(discount!.itemCode).toBe('');
  });

  // The whole point: presentation changes, the receivable does not.
  it('leaves the invoice total identical either way', () => {
    const netted = buildArSubledgerInvoice([line()], ctx());
    const split = buildArSubledgerInvoice([line()], ctx('61000'));
    expect(arSubledgerTotalCents(split)).toBe(arSubledgerTotalCents(netted));
    expect(arSubledgerTotalCents(split)).toBe(95_000);
  });

  it('emits no discount line when there is no discount', () => {
    const draft = buildArSubledgerInvoice([line({ discountCents: 0 })], ctx('61000'));
    expect(draft.lines).toHaveLength(1);
    expect(draft.lines[0]!.amountCents).toBe(139_500);
  });

  // Splitting must not become a way to smuggle a credit onto an AR invoice.
  it('still refuses a line whose discount exceeds its gross', () => {
    expect(() => buildArSubledgerInvoice([line({ discountCents: 200_000 })], ctx('61000'))).toThrow(
      /negative — a credit belongs on a credit memo/,
    );
  });

  // December's journal presented Cr 23000 gross 122,972.04 against Dr 23000
  // discount 35,971.60, netting to the 87,000.44 debited to 11001. Splitting
  // should reproduce both halves, not just the net.
  it('reproduces the gross and discount finance presented', () => {
    const draft = buildArSubledgerInvoice(
      [
        line({ stripeLineId: 'il_a', grossCents: 12_297_204, discountCents: 3_597_160 }),
      ],
      ctx('61000'),
    );
    const { grossCents, discountCents } = arSubledgerGrossAndDiscountCents(draft);
    expect(grossCents).toBe(12_297_204);
    expect(discountCents).toBe(3_597_160);
    expect(arSubledgerTotalCents(draft)).toBe(8_700_044);
  });
});
