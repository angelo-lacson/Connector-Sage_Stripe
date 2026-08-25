import { describe, expect, it } from 'vitest';

import { toXmlReverseArPaymentFunction, toXmlReverseInvoiceFunction } from '../src/xml-reverse.js';

const input = {
  recordNo: '655',
  dateReversed: '2026-08-25',
  description: 'Reversal of voided Stripe invoice in_abc',
};

describe('reversal XML', () => {
  it('keys reverse_invoice on the record number', () => {
    const xml = toXmlReverseInvoiceFunction(input, 'ctl-1');
    expect(xml).toContain('<reverse_invoice key="655">');
    expect(xml).toContain('</reverse_invoice>');
  });

  it('keys reverse_arpayment on the record number', () => {
    const xml = toXmlReverseArPaymentFunction({ ...input, recordNo: '680' }, 'ctl-2');
    expect(xml).toContain('<reverse_arpayment key="680">');
  });

  // datereversed takes the parts separately — unlike ARPYMT's mm/dd/yyyy, which
  // is the shape sitting right next to this in the same package.
  it('splits the reversal date into year, month and day', () => {
    const xml = toXmlReverseInvoiceFunction(input, 'ctl-3');
    expect(xml).toContain('<datereversed><year>2026</year><month>08</month><day>25</day></datereversed>');
  });

  it('escapes the description', () => {
    const xml = toXmlReverseInvoiceFunction({ ...input, description: 'a & b <c>' }, 'ctl-4');
    expect(xml).toContain('<description>a &amp; b &lt;c&gt;</description>');
  });
});
