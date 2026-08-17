import { describe, expect, it } from 'vitest';

import {
  normalizeSageInvoice,
  type SageArInvoice,
  type SageNormalizeConfig,
} from '../src/normalize/sage-invoice.js';

function invoice(overrides: Partial<SageArInvoice> = {}): SageArInvoice {
  return {
    id: '36',
    number: 'INV-36',
    customerId: 'cus_V4236UthgoMmrv',
    state: 'posted',
    invoiceDate: '2026-08-13',
    currency: 'USD',
    locationId: '200',
    lines: [
      {
        id: '1',
        itemCode: 'PR-003',
        description: 'Online Offer',
        amount: '500.00',
        locationId: '200',
      },
    ],
    ...overrides,
  };
}

const CONFIG: SageNormalizeConfig = { customerMap: new Map(), locationId: '200' };

describe('normalizeSageInvoice', () => {
  it('maps a posted Sage invoice onto a Stripe collection draft', () => {
    const result = normalizeSageInvoice(invoice(), CONFIG);
    expect(result).toEqual({
      kind: 'draft',
      draft: {
        sageInvoiceId: '36',
        sageInvoiceNumber: 'INV-36',
        sageCustomerId: 'cus_V4236UthgoMmrv',
        customerId: 'cus_V4236UthgoMmrv',
        customerName: '',
        collectionMethod: 'send_invoice',
        currency: 'usd',
        invoiceDate: '2026-08-13',
        lines: [{ sageLineId: '1', description: 'PR-003 Online Offer', amountCents: 50000 }],
      },
    });
  });

  it('stamps TUT-style Sage ids and Auto Charge = Yes as charge_automatically', () => {
    const result = normalizeSageInvoice(
      invoice({
        number: 'TUI-10428',
        customerId: 'TUC-1001',
        customerName: 'Castle Mazda',
      }),
      {
        customerMap: new Map([['TUC-1001', 'cus_mapped']]),
        locationId: '200',
        collectionMethods: new Map([['cus_mapped', 'charge_automatically']]),
      },
    );
    expect(result.kind).toBe('draft');
    if (result.kind !== 'draft') return;
    expect(result.draft).toMatchObject({
      sageInvoiceNumber: 'TUI-10428',
      sageCustomerId: 'TUC-1001',
      customerId: 'cus_mapped',
      customerName: 'Castle Mazda',
      collectionMethod: 'charge_automatically',
    });
  });

  it('accepts numeric Intacct amounts without float drift', () => {
    const result = normalizeSageInvoice(
      invoice({ lines: [{ id: '1', description: 'line', amount: 8.56 }] }),
      CONFIG,
    );
    expect(result.kind).toBe('draft');
    if (result.kind !== 'draft') return;
    expect(result.draft.lines[0]?.amountCents).toBe(856);
  });

  it('skips invoices that are not posted', () => {
    expect(normalizeSageInvoice(invoice({ state: 'Draft' }), CONFIG)).toEqual({
      kind: 'skip',
      reason: 'state Draft is not posted',
    });
    expect(normalizeSageInvoice(invoice({ state: 'Paid' }), CONFIG)).toMatchObject({
      kind: 'skip',
    });
  });

  it('skips invoices on a different location when a tenant location is set', () => {
    const result = normalizeSageInvoice(invoice({ locationId: '100', lines: [] }), CONFIG);
    expect(result).toEqual({ kind: 'skip', reason: 'location 100 is not 200' });
  });

  it('uses the header total when Intacct sent no lines', () => {
    const result = normalizeSageInvoice(
      invoice({ lines: [], totalAmount: '12.34' }),
      CONFIG,
    );
    expect(result.kind).toBe('draft');
    if (result.kind !== 'draft') return;
    expect(result.draft.lines).toEqual([
      { sageLineId: 'header', description: 'INV-36', amountCents: 1234 },
    ]);
  });

  it('skips a zero-amount invoice rather than creating an empty Stripe draft', () => {
    const result = normalizeSageInvoice(
      invoice({ lines: [{ id: '1', description: 'free', amount: '0.00' }] }),
      CONFIG,
    );
    expect(result).toEqual({ kind: 'skip', reason: 'zero-amount invoice' });
  });

  it('passes cus_* customers through and maps others via customerMap', () => {
    const mapped = normalizeSageInvoice(
      invoice({ customerId: 'C-00033' }),
      { ...CONFIG, customerMap: new Map([['C-00033', 'cus_mapped']]) },
    );
    expect(mapped.kind).toBe('draft');
    if (mapped.kind !== 'draft') return;
    expect(mapped.draft.customerId).toBe('cus_mapped');

    expect(() => normalizeSageInvoice(invoice({ customerId: 'C-00033' }), CONFIG)).toThrowError(
      expect.objectContaining({ name: 'SageNormalizeError', code: 'SAGE_UNMAPPED_CUSTOMER' }),
    );
  });

  it('rejects non-USD and negative lines loudly', () => {
    expect(() => normalizeSageInvoice(invoice({ currency: 'eur' }), CONFIG)).toThrowError(
      expect.objectContaining({ code: 'SAGE_UNSUPPORTED_CURRENCY' }),
    );
    expect(() =>
      normalizeSageInvoice(
        invoice({ lines: [{ id: '1', description: 'credit', amount: '-10.00' }] }),
        CONFIG,
      ),
    ).toThrowError(expect.objectContaining({ code: 'SAGE_NEGATIVE_AMOUNT' }));
  });
});
