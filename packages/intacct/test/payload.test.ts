import { buildArInvoiceJournal, ERO_AUTOHUB_PROFILE } from '@stripe-sage/core';
import { describe, expect, it } from 'vitest';

import { PayloadError, toJournalEntryPayload } from '../src/payload.js';

const CTX = {
  postingDate: '2025-12-31',
  description: 'JE to Record AR Stripe invoice Dec 29 to 31',
  tenant: ERO_AUTOHUB_PROFILE,
};

/** Castle Mazda: 950 + 445 = 1395. */
const LINES = buildArInvoiceJournal(
  [
    {
      stripeInvoiceId: 'in_a',
      stripeLineId: 'il_1',
      customerId: 'cus_SH9CoQSncoMm6I',
      customerName: 'Castle Mazda Downers Grove',
      itemCode: 'PR-007',
      invoiceDate: '2025-12-29',
      grossCents: 139500,
      discountCents: 44500,
    },
  ],
  CTX,
);

describe('toJournalEntryPayload', () => {
  it('maps a batch to one entry with the spec §2 field mapping', () => {
    const payload = toJournalEntryPayload(LINES);
    expect(payload).toEqual({
      glJournal: { id: 'GL-AR' },
      postingDate: '2025-12-31',
      description: 'JE to Record AR Stripe invoice Dec 29 to 31',
      lines: [
        {
          glAccount: { id: '11001' },
          txnType: 'debit',
          txnAmount: '950.00',
          description: '2025-12-29',
          dimensions: {
            location: { id: '200' },
            customer: { id: 'cus_SH9CoQSncoMm6I' },
            item: { id: 'PR-007' },
          },
        },
        {
          glAccount: { id: '23000' },
          txnType: 'debit',
          txnAmount: '445.00',
          description: '2025-12-29',
          dimensions: {
            location: { id: '200' },
            customer: { id: 'cus_SH9CoQSncoMm6I' },
            item: { id: 'PR-007' },
          },
        },
        {
          glAccount: { id: '23000' },
          txnType: 'credit',
          txnAmount: '1395.00',
          description: '2025-12-29',
          dimensions: {
            location: { id: '200' },
            customer: { id: 'cus_SH9CoQSncoMm6I' },
            item: { id: 'PR-007' },
          },
        },
      ],
    });
  });

  it('omits SERVICE_PROVIDER unless a field name is configured (Q3)', () => {
    const json = JSON.stringify(toJournalEntryPayload(LINES));
    expect(json).not.toContain('Castle Mazda');
    expect(json).not.toContain('serviceProvider');
  });

  it('emits SERVICE_PROVIDER under the configured field name when asked', () => {
    const payload = toJournalEntryPayload(LINES, { serviceProviderField: 'SERVICE_PROVIDER' });
    for (const line of payload.lines) {
      expect(line['SERVICE_PROVIDER']).toBe('Castle Mazda Downers Grove');
    }
    // The rest of the line is untouched by the opt-in.
    expect(payload.lines[0]).toMatchObject({
      glAccount: { id: '11001' },
      txnType: 'debit',
      txnAmount: '950.00',
    });
  });

  it('renders awkward cent values exactly', () => {
    const lines = buildArInvoiceJournal(
      [
        {
          stripeInvoiceId: 'in_b',
          stripeLineId: 'il_1',
          customerId: 'cus_x',
          customerName: 'Walser Nissan Wayzata',
          itemCode: 'PR-008',
          invoiceDate: '2025-12-30',
          grossCents: 100000,
          discountCents: 13333,
        },
      ],
      CTX,
    );
    const amounts = toJournalEntryPayload(lines).lines.map((l) => l.txnAmount);
    expect(amounts).toEqual(['866.67', '133.33', '1000.00']);
  });

  it('omits empty item and customer dimensions (activity lines have no item)', () => {
    const lines = buildArInvoiceJournal(
      [
        {
          stripeInvoiceId: 'in_a',
          stripeLineId: 'il_1',
          customerId: 'cus_x',
          customerName: 'X',
          itemCode: 'PR-007',
          invoiceDate: '2025-12-29',
          grossCents: 100,
          discountCents: 0,
        },
      ],
      CTX,
    ).map((line) => ({ ...line, itemCode: '', customerId: '' }));
    const payload = toJournalEntryPayload(lines);
    expect(payload.lines[0]?.dimensions).toEqual({ location: { id: '200' } });
  });

  it('rejects an empty batch and mixed-batch lines', () => {
    expect(() => toJournalEntryPayload([])).toThrow(PayloadError);

    const foreign = { ...LINES[0]!, postingDate: '2026-01-31' };
    expect(() => toJournalEntryPayload([...LINES, foreign])).toThrow(PayloadError);
  });
});
