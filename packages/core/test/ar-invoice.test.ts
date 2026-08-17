import { describe, expect, it } from 'vitest';
import { buildArInvoiceJournal } from '../src/je-builder/ar-invoice.js';
import {
  ERO_AUTOHUB_PROFILE,
  JeBuildError,
  type ArBatchContext,
  type ArInvoiceLineInput,
  type TenantProfile,
} from '../src/types.js';

const ctx: ArBatchContext = {
  postingDate: '2025-12-31',
  description: 'JE to Record AR Stripe invoice Dec 29 to 31',
  tenant: ERO_AUTOHUB_PROFILE,
};

function line(over: Partial<ArInvoiceLineInput> = {}): ArInvoiceLineInput {
  return {
    stripeInvoiceId: 'in_test',
    stripeLineId: 'il_test',
    customerId: 'cus_SH9CoQSncoMm6I',
    customerName: 'Castle Mazda Downers Grove',
    itemCode: 'PR-007',
    invoiceDate: '2025-12-31',
    grossCents: 139500,
    discountCents: 44500,
    ...over,
  };
}

describe('buildArInvoiceJournal', () => {
  it('emits Dr net / Dr discount / Cr gross — Castle Mazda 950 + 445 = 1395', () => {
    const lines = buildArInvoiceJournal([line()], ctx);

    expect(lines).toHaveLength(3);
    expect(lines.map((l) => [l.accountNo, l.debitCents, l.creditCents])).toEqual([
      ['11001', 95000, null],
      ['23000', 44500, null],
      ['23000', null, 139500],
    ]);
  });

  it('debits 11001 with net only, not net + discount', () => {
    // design.md §7.1 labels this line "Net + discount", which is the sum of both
    // debit lines. Following the spec literally would put 139500 here and leave
    // the entry out of balance by the discount.
    const [net] = buildArInvoiceJournal([line()], ctx);
    expect(net!.debitCents).toBe(95000);
    expect(net!.debitCents).not.toBe(139500);
  });

  it('omits the discount line entirely when the discount is zero', () => {
    // Pedder Hyundai PR-007: 46.59 with no 23000 debit row. 11 of the 118
    // invoice lines in the Dec W5 batch look like this.
    const lines = buildArInvoiceJournal(
      [line({ grossCents: 4659, discountCents: 0, itemCode: 'PR-007' })],
      ctx,
    );
    expect(lines).toHaveLength(2);
    expect(lines.map((l) => [l.accountNo, l.debitCents, l.creditCents])).toEqual([
      ['11001', 4659, null],
      ['23000', null, 4659],
    ]);
  });

  it('handles a 50% discount — Galpin Honda 999.50 + 999.50 = 1999', () => {
    const lines = buildArInvoiceJournal(
      [line({ grossCents: 199900, discountCents: 99950 })],
      ctx,
    );
    expect(lines[0]!.debitCents).toBe(99950);
    expect(lines[1]!.debitCents).toBe(99950);
    expect(lines[2]!.creditCents).toBe(199900);
  });

  it('groups by account block, matching the legacy file order', () => {
    const lines = buildArInvoiceJournal([line(), line({ itemCode: 'PR-003' })], ctx);
    expect(lines.map((l) => `${l.accountNo}${l.debitCents !== null ? 'Dr' : 'Cr'}`)).toEqual([
      '11001Dr',
      '11001Dr',
      '23000Dr',
      '23000Dr',
      '23000Cr',
      '23000Cr',
    ]);
  });

  it('numbers lines sequentially from 1', () => {
    const lines = buildArInvoiceJournal([line(), line({ itemCode: 'PR-003' })], ctx);
    expect(lines.map((l) => l.lineNo)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('carries batch context onto every line and the invoice date into memo', () => {
    const lines = buildArInvoiceJournal([line({ invoiceDate: '2025-12-29' })], ctx);
    for (const l of lines) {
      expect(l.journal).toBe('GL-AR');
      expect(l.postingDate).toBe('2025-12-31');
      expect(l.locationId).toBe('200');
      expect(l.memo).toBe('2025-12-29');
    }
  });

  it('tags provenance so lines can be traced back and keyed for idempotency', () => {
    const lines = buildArInvoiceJournal(
      [line({ stripeInvoiceId: 'in_abc', stripeLineId: 'il_xyz' })],
      ctx,
    );
    expect(lines.map((l) => l.source.leg)).toEqual(['ar-net', 'discount', 'gross']);
    for (const l of lines) {
      expect(l.source.invoiceId).toBe('in_abc');
      expect(l.source.lineId).toBe('il_xyz');
    }
  });

  it('balances across a mixed batch', () => {
    const lines = buildArInvoiceJournal(
      [
        line(),
        line({ grossCents: 4659, discountCents: 0 }),
        line({ grossCents: 100000, discountCents: 13333 }),
        line({ grossCents: 160000, discountCents: 45714 }),
      ],
      ctx,
    );
    const debits = lines.reduce((n, l) => n + (l.debitCents ?? 0), 0);
    const credits = lines.reduce((n, l) => n + (l.creditCents ?? 0), 0);
    expect(debits).toBe(credits);
    expect(credits).toBe(139500 + 4659 + 100000 + 160000);
  });

  it('swaps debit/credit for a negative gross so Intacct never sees a negative amount', () => {
    const lines = buildArInvoiceJournal([line({ grossCents: -5000, discountCents: 0 })], ctx);
    expect(lines.map((l) => [l.accountNo, l.debitCents, l.creditCents])).toEqual([
      ['11001', null, 5000],
      ['23000', 5000, null],
    ]);
    const debits = lines.reduce((n, l) => n + (l.debitCents ?? 0), 0);
    const credits = lines.reduce((n, l) => n + (l.creditCents ?? 0), 0);
    expect(debits).toBe(credits);
  });

  it('returns nothing for an empty batch rather than an empty JE', () => {
    expect(buildArInvoiceJournal([], ctx)).toEqual([]);
  });

  describe('rejects bad input rather than posting it', () => {
    it('discount greater than gross', () => {
      expect(() => buildArInvoiceJournal([line({ grossCents: 1000, discountCents: 1001 })], ctx))
        .toThrow(JeBuildError);
    });

    it('negative discount', () => {
      const err = catchError(() =>
        buildArInvoiceJournal([line({ discountCents: -1 })], ctx),
      );
      expect(err).toBeInstanceOf(JeBuildError);
      expect((err as JeBuildError).code).toBe('JE_INVALID_DISCOUNT');
    });

    it('non-integer amounts, which would mean cents were never normalized', () => {
      const err = catchError(() =>
        buildArInvoiceJournal([line({ grossCents: 1395.5, discountCents: 445 })], ctx),
      );
      expect((err as JeBuildError).code).toBe('JE_INVALID_AMOUNT');
    });
  });
});

function catchError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  throw new Error('expected the call to throw, but it did not');
}

describe('tenant profile (the reference file is ERO\'s company, not ours)', () => {
  const SANDBOX: TenantProfile = {
    name: 'sandbox',
    journal: 'JE-TEST',
    arAccount: '10500',
    deferredRevenueAccount: '24000',
    stripeBalanceAccount: '10022',
    feeAccount: '67010',
    locationId: '100',
  };

  it('every posted identifier comes from the profile', () => {
    const lines = buildArInvoiceJournal([line()], { ...ctx, tenant: SANDBOX });
    for (const l of lines) {
      expect(l.journal).toBe('JE-TEST');
      expect(l.locationId).toBe('100');
    }
    expect(lines.map((l) => l.accountNo)).toEqual(['10500', '24000', '24000']);
  });

  it('the ERO profile still produces the reference file\'s identifiers', () => {
    const lines = buildArInvoiceJournal([line()], ctx);
    expect(lines[0]).toMatchObject({ journal: 'GL-AR', accountNo: '11001', locationId: '200' });
    expect(lines.at(-1)).toMatchObject({ accountNo: '23000' });
  });

  it('swapping profiles changes nothing about the amounts', () => {
    const a = buildArInvoiceJournal([line()], ctx);
    const b = buildArInvoiceJournal([line()], { ...ctx, tenant: SANDBOX });
    expect(b.map((l) => [l.debitCents, l.creditCents])).toEqual(a.map((l) => [l.debitCents, l.creditCents]));
  });
});
