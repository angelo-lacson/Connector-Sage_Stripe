import { describe, expect, it } from 'vitest';

import { arInvoiceLineListPath, arInvoicePath, parseArInvoice, parseArInvoiceLines, parseArInvoiceList, parseArInvoiceRow } from '../src/ar-invoice.js';

const REST_INVOICE = {
  key: '36',
  id: 'INV-36',
  invoiceNumber: 'INV-36',
  state: 'posted',
  invoiceDate: '2026-08-13T00:00:00Z',
  currency: 'USD',
  customer: { id: 'cus_V4236UthgoMmrv', key: '12' },
  location: { id: '200' },
  totalAmount: '500.00',
  lines: {
    'ia::result': [
      {
        key: '1',
        description: 'Online Offer',
        txnAmount: '500.00',
        item: { id: 'PR-003' },
        location: { id: '200' },
      },
    ],
  },
};

describe('parseArInvoice', () => {
  it('reads the REST envelope and nested line ia::result', () => {
    expect(parseArInvoice({ 'ia::result': REST_INVOICE })).toEqual({
      id: '36',
      number: 'INV-36',
      customerId: 'cus_V4236UthgoMmrv',
      state: 'posted',
      invoiceDate: '2026-08-13',
      currency: 'USD',
      locationId: '200',
      totalAmount: '500.00',
      lines: [
        {
          id: '1',
          itemCode: 'PR-003',
          description: 'Online Offer',
          amount: '500.00',
          locationId: '200',
        },
      ],
    });
  });

  it('accepts a list envelope and drops rows that have no key', () => {
    const list = parseArInvoiceList({
      'ia::result': [REST_INVOICE, { state: 'posted' }],
    });
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe('36');
  });

  it('reads the customer display name when Intacct nested it', () => {
    const parsed = parseArInvoiceRow({
      ...REST_INVOICE,
      customer: { id: 'TUC-1001', name: 'Castle Mazda' },
    });
    expect(parsed.customerId).toBe('TUC-1001');
    expect(parsed.customerName).toBe('Castle Mazda');
  });

  it('falls back to header total when lines are missing', () => {
    const parsed = parseArInvoiceRow({
      key: '9',
      customer: 'cus_x',
      state: 'posted',
      invoiceDate: '2026-08-01',
      currency: 'USD',
      totalAmount: '12.34',
    });
    expect(parsed.lines).toEqual([]);
    expect(parsed.totalAmount).toBe('12.34');
  });
});

describe('AR invoice REST paths', () => {
  it('does not use $expand — REST v1 rejects it (REST-1034)', () => {
    expect(arInvoicePath('36')).toBe('/objects/accounts-receivable/invoice/36');
    expect(arInvoicePath('36')).not.toContain('$expand');
    expect(arInvoiceLineListPath('36')).toBe(
      "/objects/accounts-receivable/invoice-line?$filter=invoice.key%20eq%20'36'",
    );
  });

  it('parses a standalone invoice-line list', () => {
    expect(
      parseArInvoiceLines({
        'ia::result': [
          { key: '1', description: 'Online Offer', txnAmount: '25.00', item: { id: 'PR-003' } },
        ],
      }),
    ).toEqual([
      { id: '1', itemCode: 'PR-003', description: 'Online Offer', amount: '25.00' },
    ]);
  });
});
