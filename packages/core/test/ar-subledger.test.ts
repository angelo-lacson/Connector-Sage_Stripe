import { describe, expect, it } from 'vitest';

import { InMemoryPostingLedger } from '../src/idempotency/posting-ledger.js';
import { buildArSubledgerInvoice, arSubledgerTotalCents } from '../src/je-builder/ar-subledger.js';
import { buildArInvoiceJournal } from '../src/je-builder/ar-invoice.js';
import {
  amountIsNet,
  invoiceDateOfUtc,
  postPaidAndOpenOnly,
  type StripeInvoice,
} from '../src/normalize/stripe-invoice.js';
import {
  arSubledgerKey,
  replicatedSageInvoiceKey,
  runArSubledgerInvoice,
  type ArSubledgerCreateResult,
  type ArSubledgerDeps,
} from '../src/orchestrate/ar-subledger.js';
import { ERO_AUTOHUB_PROFILE, JeBuildError, type ArInvoiceLineInput } from '../src/types.js';

/** Castle Mazda / PR-007, Dec Week 5: net 950 + discount 445 = gross 1395. */
const CASTLE: ArInvoiceLineInput = {
  stripeInvoiceId: 'in_castle',
  stripeLineId: 'il_1',
  customerId: 'cus_SH9CoQSncoMm6I',
  customerName: 'Castle Mazda Downers Grove',
  itemCode: 'PR-007',
  invoiceDate: '2025-12-29',
  grossCents: 139_500,
  discountCents: 44_500,
};

const CTX = {
  tenant: ERO_AUTOHUB_PROFILE,
  dueDate: '2026-01-28',
  description: 'Stripe invoice in_castle',
};

describe('buildArSubledgerInvoice', () => {
  it('bills the net, which is what the customer actually owes', () => {
    const draft = buildArSubledgerInvoice([CASTLE], CTX);

    expect(draft.lines[0]?.amountCents).toBe(95_000);
    expect(arSubledgerTotalCents(draft)).toBe(95_000);
  });

  it('leaves the ledger in the same net position as the journal it replaces', () => {
    // The journal nets 23000 to −net (Cr gross, Dr discount) and 11001 to +net.
    // An AR invoice for the net must land on the same numbers, or switching
    // posting mode would silently move the books.
    const journal = buildArInvoiceJournal([CASTLE], {
      postingDate: '2025-12-31',
      description: 'JE to Record AR Stripe invoice Dec 29 to 31',
      tenant: ERO_AUTOHUB_PROFILE,
    });
    const arNet = journal
      .filter((line) => line.accountNo === ERO_AUTOHUB_PROFILE.arAccount)
      .reduce((sum, line) => sum + (line.debitCents ?? 0) - (line.creditCents ?? 0), 0);
    const deferredNet = journal
      .filter((line) => line.accountNo === ERO_AUTOHUB_PROFILE.deferredRevenueAccount)
      .reduce((sum, line) => sum + (line.creditCents ?? 0) - (line.debitCents ?? 0), 0);

    const draft = buildArSubledgerInvoice([CASTLE], CTX);

    expect(arNet).toBe(arSubledgerTotalCents(draft));
    expect(deferredNet).toBe(arSubledgerTotalCents(draft));
  });

  it('carries the item, the customer and the UTC invoice date across', () => {
    const draft = buildArSubledgerInvoice([CASTLE], CTX);

    expect(draft.customerId).toBe('cus_SH9CoQSncoMm6I');
    expect(draft.locationId).toBe('200');
    expect(draft.lines[0]?.itemCode).toBe('PR-007');
    expect(draft.lines[0]?.description).toBe('2025-12-29');
  });

  it('references the Stripe invoice so Sage can be traced back', () => {
    expect(buildArSubledgerInvoice([CASTLE], CTX).referenceNumber).toBe('in_castle');
  });

  it('omits the revenue account unless the tenant names one', () => {
    expect(buildArSubledgerInvoice([CASTLE], CTX).revenueAccount).toBeUndefined();
    expect(
      buildArSubledgerInvoice([CASTLE], { ...CTX, revenueAccount: '23000' }).revenueAccount,
    ).toBe('23000');
  });

  it('keeps a multi-item invoice as one document', () => {
    const draft = buildArSubledgerInvoice(
      [
        { ...CASTLE, stripeLineId: 'il_1', itemCode: 'PR-007', grossCents: 139_500, discountCents: 27_390 },
        { ...CASTLE, stripeLineId: 'il_2', itemCode: 'PR-003', grossCents: 49_500, discountCents: 9_719 },
      ],
      CTX,
    );

    expect(draft.lines).toHaveLength(2);
    expect(arSubledgerTotalCents(draft)).toBe(112_110 + 39_781);
  });

  it('refuses to merge lines from two Stripe invoices', () => {
    expect(() =>
      buildArSubledgerInvoice([CASTLE, { ...CASTLE, stripeInvoiceId: 'in_other' }], CTX),
    ).toThrow(JeBuildError);
  });

  it('refuses a negative net and points at the credit memo', () => {
    expect(() =>
      buildArSubledgerInvoice([{ ...CASTLE, grossCents: -100, discountCents: 0 }], CTX),
    ).toThrow(/credit memo/);
  });

  it('refuses a due date before the invoice date', () => {
    expect(() => buildArSubledgerInvoice([CASTLE], { ...CTX, dueDate: '2025-12-01' })).toThrow(
      JeBuildError,
    );
  });

  it('refuses to build nothing', () => {
    expect(() => buildArSubledgerInvoice([], CTX)).toThrow(JeBuildError);
  });
});

// --- orchestration -----------------------------------------------------------

const STRIPE_INVOICE: StripeInvoice = {
  id: 'in_castle',
  customer: 'cus_SH9CoQSncoMm6I',
  customer_name: 'Castle Mazda Downers Grove',
  status: 'paid',
  created: Date.parse('2025-12-29T14:00:00Z') / 1000,
  currency: 'usd',
  lines: {
    data: [
      {
        id: 'il_1',
        amount: 95_000,
        currency: 'usd',
        discount_amounts: [{ amount: 44_500 }],
        price: { id: 'price_castle', product: 'prod_castle' },
      },
    ],
  },
};

function deps(overrides: Partial<ArSubledgerDeps> = {}): ArSubledgerDeps {
  const created: ArSubledgerCreateResult = { created: true, sageInvoiceKey: '1234' };
  return {
    normalize: {
      itemMap: new Map([['price_castle', 'PR-007']]),
      amountDerivation: amountIsNet,
      invoiceDateOf: invoiceDateOfUtc,
      invoiceStatusRule: postPaidAndOpenOnly,
    },
    tenant: ERO_AUTOHUB_PROFILE,
    ledger: new InMemoryPostingLedger(),
    poster: { create: () => Promise.resolve(created) },
    ...overrides,
  };
}

describe('runArSubledgerInvoice', () => {
  it('creates the invoice and stores the Sage key on the ledger', async () => {
    const d = deps();

    const outcome = await runArSubledgerInvoice(STRIPE_INVOICE, d);

    expect(outcome).toMatchObject({ posted: true, reason: 'posted', sageInvoiceKey: '1234' });
    expect(outcome.totalCents).toBe(95_000);
    expect((await d.ledger.get(arSubledgerKey('in_castle')))?.state).toBe('posted');
  });

  it('never creates a second invoice for a redelivered event', async () => {
    const d = deps();
    let calls = 0;
    const counting = {
      ...d,
      poster: {
        create: () => {
          calls += 1;
          return Promise.resolve<ArSubledgerCreateResult>({ created: true, sageInvoiceKey: '1234' });
        },
      },
    };

    await runArSubledgerInvoice(STRIPE_INVOICE, counting);
    const second = await runArSubledgerInvoice(STRIPE_INVOICE, counting);

    expect(calls).toBe(1);
    expect(second).toMatchObject({ posted: false, reason: 'already-posted', sageInvoiceKey: '1234' });
  });

  it('hands cash apply the Sage key through the ledger', async () => {
    const d = deps();
    await runArSubledgerInvoice(STRIPE_INVOICE, d);

    await expect(replicatedSageInvoiceKey(d.ledger, 'in_castle')).resolves.toBe('1234');
  });

  it('reports no key until the invoice is actually posted', async () => {
    const d = deps({ poster: { create: () => Promise.resolve({ created: false, payload: {} }) } });
    await runArSubledgerInvoice(STRIPE_INVOICE, d);

    await expect(replicatedSageInvoiceKey(d.ledger, 'in_castle')).resolves.toBeUndefined();
  });

  it('leaves the ledger untouched on a dry run', async () => {
    const d = deps({ poster: { create: () => Promise.resolve({ created: false, payload: {} }) } });

    const outcome = await runArSubledgerInvoice(STRIPE_INVOICE, d);

    expect(outcome).toMatchObject({ posted: false, reason: 'dry-run', totalCents: 95_000 });
    expect(await d.ledger.get(arSubledgerKey('in_castle'))).toBeUndefined();
  });

  it('releases the claim when Intacct rejects the invoice', async () => {
    const d = deps({
      poster: {
        create: () => Promise.reject(new Error('AR-1234 customer does not exist')),
      },
    });

    await expect(runArSubledgerInvoice(STRIPE_INVOICE, d)).rejects.toThrow('AR-1234');
    expect(await d.ledger.get(arSubledgerKey('in_castle'))).toBeUndefined();
  });

  it('skips the excluded house account, exactly as the journal path does', async () => {
    const outcome = await runArSubledgerInvoice(
      { ...STRIPE_INVOICE, customer: 'cus_IH9PQvVo0O2Gjq' },
      deps(),
    );

    expect(outcome).toMatchObject({ posted: false, reason: 'skipped' });
  });

  it('skips a voided invoice under the paid-and-open rule', async () => {
    const outcome = await runArSubledgerInvoice({ ...STRIPE_INVOICE, status: 'void' }, deps());

    expect(outcome).toMatchObject({ posted: false, reason: 'skipped' });
  });

  it('defaults the due date to 30 days when Stripe carries none', async () => {
    let seen = '';
    await runArSubledgerInvoice(
      STRIPE_INVOICE,
      deps({
        poster: {
          create: (draft) => {
            seen = draft.dueDate;
            return Promise.resolve({ created: true, sageInvoiceKey: '1' });
          },
        },
      }),
    );

    expect(seen).toBe('2026-01-28');
  });

  it("uses Stripe's due date when it has one", async () => {
    let seen = '';
    await runArSubledgerInvoice(
      { ...STRIPE_INVOICE, due_date: Date.parse('2026-02-15T00:00:00Z') / 1000 },
      deps({
        poster: {
          create: (draft) => {
            seen = draft.dueDate;
            return Promise.resolve({ created: true, sageInvoiceKey: '1' });
          },
        },
      }),
    );

    expect(seen).toBe('2026-02-15');
  });

  it('passes the Stripe number through only when one sequence is wanted', async () => {
    const capture = async (useStripeInvoiceNumber: boolean) => {
      let seen: string | undefined;
      await runArSubledgerInvoice(
        { ...STRIPE_INVOICE, number: 'C0DE1234-0001' },
        deps({
          useStripeInvoiceNumber,
          poster: {
            create: (draft) => {
              seen = draft.invoiceNumber;
              return Promise.resolve({ created: true, sageInvoiceKey: '1' });
            },
          },
        }),
      );
      return seen;
    };

    await expect(capture(true)).resolves.toBe('C0DE1234-0001');
    await expect(capture(false)).resolves.toBeUndefined();
  });
});
