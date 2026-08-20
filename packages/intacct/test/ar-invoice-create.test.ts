import { describe, expect, it } from 'vitest';

import {
  arInvoiceHintOf,
  toArInvoicePayload,
  type ArInvoiceCreateInput,
} from '../src/ar-invoice-create.js';
import { PayloadError } from '../src/payload.js';

/** Castle Mazda / PR-007 from the Dec Week 5 batch, as an AR invoice. */
const CASTLE_MAZDA: ArInvoiceCreateInput = {
  customerId: 'cus_SH9CoQSncoMm6I',
  invoiceDate: '2025-12-29',
  dueDate: '2026-01-28',
  locationId: '200',
  referenceNumber: 'in_1SkWdlFBnshP8GMF878cbEXM',
  description: 'Stripe invoice in_1SkWdlFBnshP8GMF878cbEXM',
  lines: [
    { itemCode: 'PR-007', amountCents: 95_000, description: '2025-12-29' },
  ],
};

describe('toArInvoicePayload', () => {
  it('maps the header the way the read-side parser expects to see it', () => {
    const payload = toArInvoicePayload(CASTLE_MAZDA);

    expect(payload.customer).toEqual({ id: 'cus_SH9CoQSncoMm6I' });
    expect(payload.invoiceDate).toBe('2025-12-29');
    expect(payload.dueDate).toBe('2026-01-28');
    expect(payload.location).toEqual({ id: '200' });
    expect(payload.referenceNumber).toBe('in_1SkWdlFBnshP8GMF878cbEXM');
  });

  it('sends the amount as a string, as the journal entry had to', () => {
    const [line] = toArInvoicePayload(CASTLE_MAZDA).lines;

    expect(line?.txnAmount).toBe('950.00');
    expect(typeof line?.txnAmount).toBe('string');
  });

  it('puts the line memo on `description`, never `memo`', () => {
    const [line] = toArInvoicePayload(CASTLE_MAZDA).lines;

    expect(line?.description).toBe('2025-12-29');
    expect(line).not.toHaveProperty('memo');
  });

  it('omits the GL account so Intacct derives it from the item', () => {
    const [line] = toArInvoicePayload(CASTLE_MAZDA).lines;

    expect(line).not.toHaveProperty('glAccount');
  });

  it('names the GL account when the tenant supplies one', () => {
    const payload = toArInvoicePayload({
      ...CASTLE_MAZDA,
      lines: [{ ...CASTLE_MAZDA.lines[0]!, glAccountNo: '23000' }],
    });

    expect(payload.lines[0]?.glAccount).toEqual({ id: '23000' });
  });

  it('omits the invoice number so Intacct assigns from its own sequence', () => {
    expect(toArInvoicePayload(CASTLE_MAZDA)).not.toHaveProperty('invoiceNumber');
  });

  it('passes the invoice number through when one sequence is wanted', () => {
    const payload = toArInvoicePayload({ ...CASTLE_MAZDA, invoiceNumber: 'C0DE1234-0001' });

    expect(payload.invoiceNumber).toBe('C0DE1234-0001');
  });

  it('omits an empty optional rather than sending a blank string', () => {
    const payload = toArInvoicePayload({ ...CASTLE_MAZDA, referenceNumber: '   ' });

    expect(payload).not.toHaveProperty('referenceNumber');
  });

  it('keeps multiple lines in order, one per Stripe line', () => {
    const payload = toArInvoicePayload({
      ...CASTLE_MAZDA,
      lines: [
        { itemCode: 'PR-007', amountCents: 112_110, description: '2025-12-30' },
        { itemCode: 'PR-003', amountCents: 39_781, description: '2025-12-30' },
        { itemCode: 'PR-008', amountCents: 112_110, description: '2025-12-30' },
      ],
    });

    expect(payload.lines.map((line) => line.item?.id)).toEqual(['PR-007', 'PR-003', 'PR-008']);
    expect(payload.lines.map((line) => line.txnAmount)).toEqual(['1121.10', '397.81', '1121.10']);
  });

  it('allows an amount-only line when the tenant has no item mapping', () => {
    const payload = toArInvoicePayload({
      ...CASTLE_MAZDA,
      lines: [{ amountCents: 10_100, description: 'Sage invoice INV-00044' }],
    });

    expect(payload.lines[0]).not.toHaveProperty('item');
    expect(payload.lines[0]?.txnAmount).toBe('101.00');
  });

  it('refuses a customer it cannot name — the dimension is fixed in Intacct', () => {
    expect(() => toArInvoicePayload({ ...CASTLE_MAZDA, customerId: '' })).toThrow(PayloadError);
  });

  it('refuses an invoice with no lines', () => {
    expect(() => toArInvoicePayload({ ...CASTLE_MAZDA, lines: [] })).toThrow(PayloadError);
  });

  it('refuses a due date before the invoice date', () => {
    expect(() =>
      toArInvoicePayload({ ...CASTLE_MAZDA, dueDate: '2025-12-28' }),
    ).toThrow(PayloadError);
  });

  it('refuses a non-ISO date rather than letting Intacct guess', () => {
    expect(() =>
      toArInvoicePayload({ ...CASTLE_MAZDA, invoiceDate: '12/29/2025' }),
    ).toThrow(PayloadError);
  });

  it('refuses a negative line and points at the credit memo', () => {
    expect(() =>
      toArInvoicePayload({
        ...CASTLE_MAZDA,
        lines: [{ ...CASTLE_MAZDA.lines[0]!, amountCents: -95_000 }],
      }),
    ).toThrow(/credit memo/);
  });

  it('refuses fractional cents', () => {
    expect(() =>
      toArInvoicePayload({
        ...CASTLE_MAZDA,
        lines: [{ ...CASTLE_MAZDA.lines[0]!, amountCents: 950.5 }],
      }),
    ).toThrow(PayloadError);
  });
});

describe('arInvoiceHintOf', () => {
  it('names the invoice so a 400 is diagnosable without the request body', () => {
    const hint = arInvoiceHintOf(toArInvoicePayload(CASTLE_MAZDA));

    expect(hint).toContain('customer=cus_SH9CoQSncoMm6I');
    expect(hint).toContain('ref=in_1SkWdlFBnshP8GMF878cbEXM');
    expect(hint).toContain('total=950.00');
    expect(hint).toContain('items=PR-007');
  });
});
