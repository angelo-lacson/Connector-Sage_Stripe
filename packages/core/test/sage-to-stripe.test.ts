import { describe, expect, it } from 'vitest';

import { InMemoryPostingLedger, postingKey } from '../src/idempotency/posting-ledger.js';
import { normalizeSageInvoice } from '../src/normalize/sage-invoice.js';
import type { SageArInvoice } from '../src/normalize/sage-invoice.js';
import type { StripeCollectionDraft } from '../src/normalize/sage-invoice.js';
import {
  runSageToStripe,
  SAGE_TO_STRIPE_WINDOW,
  type SageToStripeDeps,
  type StripeCollectResult,
  type StripeInvoicePoster,
} from '../src/orchestrate/sage-to-stripe.js';

function invoice(id: string, overrides: Partial<SageArInvoice> = {}): SageArInvoice {
  return {
    id,
    number: `INV-${id}`,
    customerId: 'cus_demo',
    state: 'posted',
    invoiceDate: '2026-08-13',
    currency: 'usd',
    lines: [{ id: '1', description: 'Online Offer', amount: '500.00' }],
    ...overrides,
  };
}

class FakePoster implements StripeInvoicePoster {
  readonly drafts: StripeCollectionDraft[] = [];
  constructor(private readonly result: StripeCollectResult | Error = { created: true, stripeInvoiceId: 'in_1' }) {}
  create(draft: StripeCollectionDraft): Promise<StripeCollectResult> {
    this.drafts.push(draft);
    if (this.result instanceof Error) return Promise.reject(this.result);
    return Promise.resolve(this.result);
  }
}

function deps(overrides: Partial<SageToStripeDeps> = {}): SageToStripeDeps {
  return {
    normalize: { customerMap: new Map() },
    ledger: new InMemoryPostingLedger(),
    poster: new FakePoster(),
    ...overrides,
  };
}

describe('runSageToStripe', () => {
  it('creates a Stripe invoice and records the Stripe id on the ledger', async () => {
    const ledger = new InMemoryPostingLedger();
    const poster = new FakePoster({
      created: true,
      stripeInvoiceId: 'in_live',
      hostedInvoiceUrl: 'https://invoice.stripe.com/i/acct_x/test',
    });

    const outcome = await runSageToStripe([invoice('36')], deps({ ledger, poster }));

    expect(outcome).toMatchObject({
      attempted: 1,
      created: 1,
      failed: 0,
      results: [
        {
          sageInvoiceId: '36',
          status: 'created',
          stripeInvoiceId: 'in_live',
          hostedInvoiceUrl: 'https://invoice.stripe.com/i/acct_x/test',
        },
      ],
    });
    expect(poster.drafts).toHaveLength(1);
    expect(await ledger.get(postingKey('SAGE-STRIPE', '36', 'collect'))).toMatchObject({
      state: 'posted',
      windowId: SAGE_TO_STRIPE_WINDOW,
      intacctRef: 'in_live',
    });
  });

  it('writes the Stripe id back to Sage after create', async () => {
    const writes: [string, string][] = [];
    const outcome = await runSageToStripe(
      [invoice('36')],
      deps({
        writeBack: {
          recordStripeInvoiceId(sageInvoiceId, stripeInvoiceId) {
            writes.push([sageInvoiceId, stripeInvoiceId]);
            return Promise.resolve();
          },
        },
      }),
    );
    expect(writes).toEqual([['36', 'in_1']]);
    expect(outcome.results[0]).toMatchObject({ status: 'created', sageWriteBack: 'ok' });
  });

  it('keeps the Stripe invoice when Sage write-back fails', async () => {
    const ledger = new InMemoryPostingLedger();
    const outcome = await runSageToStripe(
      [invoice('36')],
      deps({
        ledger,
        writeBack: {
          recordStripeInvoiceId() {
            return Promise.reject(new Error('posted invoices are locked'));
          },
        },
      }),
    );
    expect(outcome.results[0]).toMatchObject({
      status: 'created',
      sageWriteBack: 'failed',
      writeBackError: 'posted invoices are locked',
    });
    expect(await ledger.get(postingKey('SAGE-STRIPE', '36', 'collect'))).toMatchObject({
      state: 'posted',
      intacctRef: 'in_1',
    });
  });

  it('dry-run builds the payload, creates nothing, and leaves the ledger empty', async () => {
    const ledger = new InMemoryPostingLedger();
    const poster = new FakePoster({ created: false, payload: { customer: 'cus_demo' } });

    const outcome = await runSageToStripe([invoice('36')], deps({ ledger, poster }));

    expect(outcome.dryRunCount).toBe(1);
    expect(outcome.created).toBe(0);
    expect(outcome.results[0]).toMatchObject({ status: 'dry-run' });
    expect(await ledger.get(postingKey('SAGE-STRIPE', '36', 'collect'))).toBeUndefined();
  });

  it('is idempotent: a second run reports already-posted and does not call Stripe again', async () => {
    const ledger = new InMemoryPostingLedger();
    const poster = new FakePoster({ created: true, stripeInvoiceId: 'in_1' });
    const d = deps({ ledger, poster });

    await runSageToStripe([invoice('36')], d);
    const again = await runSageToStripe([invoice('36')], d);

    expect(poster.drafts).toHaveLength(1);
    expect(again.alreadyPosted).toBe(1);
    expect(again.results[0]).toMatchObject({ status: 'already-posted', stripeInvoiceId: 'in_1' });
  });

  it('continues after a failed invoice so a poll is not all-or-nothing', async () => {
    const outcome = await runSageToStripe(
      [invoice('bad', { customerId: 'C-NOPE' }), invoice('good')],
      deps(),
    );

    expect(outcome.failed).toBe(1);
    expect(outcome.created).toBe(1);
    expect(outcome.results[0]).toMatchObject({ status: 'failed', code: 'SAGE_UNMAPPED_CUSTOMER' });
    expect(outcome.results[1]).toMatchObject({ status: 'created' });
  });

  it('keeps result order when later invoices finish first', async () => {
    class SlowFirstPoster implements StripeInvoicePoster {
      create(draft: StripeCollectionDraft): Promise<StripeCollectResult> {
        const wait = draft.sageInvoiceId === 'slow' ? 30 : 0;
        return new Promise((resolve) => {
          setTimeout(() => resolve({ created: true, stripeInvoiceId: `in_${draft.sageInvoiceId}` }), wait);
        });
      }
    }

    const outcome = await runSageToStripe(
      [invoice('slow'), invoice('fast')],
      deps({ poster: new SlowFirstPoster() }),
    );

    expect(outcome.results.map((r) => r.sageInvoiceId)).toEqual(['slow', 'fast']);
    expect(outcome.created).toBe(2);
  });

  it('skips drafts without touching Stripe or the ledger', async () => {
    const poster = new FakePoster();
    const ledger = new InMemoryPostingLedger();
    const outcome = await runSageToStripe(
      [invoice('d', { state: 'draft' })],
      deps({ poster, ledger }),
    );
    expect(outcome.skipped).toBe(1);
    expect(poster.drafts).toHaveLength(0);
    expect(await ledger.get(postingKey('SAGE-STRIPE', 'd', 'collect'))).toBeUndefined();
  });

  it('waits for an in-flight worker instead of creating a second Stripe invoice', async () => {
    const ledger = new InMemoryPostingLedger();
    const key = postingKey('SAGE-STRIPE', '36', 'collect');
    await ledger.claim([key], SAGE_TO_STRIPE_WINDOW);
    const poster = new FakePoster({ created: true, stripeInvoiceId: 'in_second' });

    const pending = runSageToStripe([invoice('36')], deps({ ledger, poster }));
    await new Promise((resolve) => setTimeout(resolve, 80));
    await ledger.markPosted([key], 'in_first');
    const outcome = await pending;

    expect(poster.drafts).toHaveLength(0);
    expect(outcome.alreadyPosted).toBe(1);
    expect(outcome.results[0]).toMatchObject({ status: 'already-posted', stripeInvoiceId: 'in_first' });
  });

  it('releases the claim when Stripe create throws, so a retry can claim again', async () => {
    const ledger = new InMemoryPostingLedger();
    const poster = new FakePoster(new Error('stripe down'));
    const outcome = await runSageToStripe([invoice('36')], deps({ ledger, poster }));

    expect(outcome.failed).toBe(1);
    expect(await ledger.get(postingKey('SAGE-STRIPE', '36', 'collect'))).toBeUndefined();
  });
});

/**
 * Regression for the 20 Aug 2026 feedback loop.
 *
 * Switching Leg A to the AR sub-ledger made it write the exact object Leg B
 * watches for. With no way to tell which system originated an invoice, the two
 * legs fed each other for eleven hours: 1,093 Sage invoices, 1,125 Stripe ones.
 */
describe('loop guard — invoices that already have a Stripe counterpart', () => {
  const SAGE_ORIGIN: SageArInvoice = {
    id: '900',
    number: 'INV-00900',
    customerId: 'cus_x',
    state: 'posted',
    invoiceDate: '2026-08-21',
    currency: 'USD',
    locationId: '200',
    lines: [{ id: 'l1', description: 'Service', amount: '100.00' }],
  };

  it('collects a genuine Sage-origin invoice', () => {
    const result = normalizeSageInvoice(SAGE_ORIGIN, { customerMap: new Map() });

    expect(result.kind).toBe('draft');
  });

  it('refuses one Leg A replicated from Stripe', () => {
    // This is the loop: Leg A stamps the Stripe id here when it replicates.
    const result = normalizeSageInvoice(
      { ...SAGE_ORIGIN, referenceNumber: 'in_1U6Z9hFTvObj5mNpU5dAmJux' },
      { customerMap: new Map() },
    );

    expect(result.kind).toBe('skip');
    if (result.kind !== 'skip') return;
    expect(result.reason).toContain('already has a Stripe invoice');
  });

  it('refuses one Leg B has already collected', () => {
    // Leg B writes the same field back after creating a Stripe invoice, so this
    // also stops a second Stripe invoice for the same Sage document.
    const result = normalizeSageInvoice(
      { ...SAGE_ORIGIN, referenceNumber: 'in_1U6icmFTvObj5mNp2049sQwY' },
      { customerMap: new Map() },
    );

    expect(result.kind).toBe('skip');
  });

  it('still collects when the reference is a real purchase order', () => {
    // referenceNumber is a customer PO field in ordinary use. Only Stripe ids
    // block collection, so normal Sage workflow is unaffected.
    for (const ref of ['PO6917', 'INV-2026-04', '', '   ']) {
      const result = normalizeSageInvoice(
        { ...SAGE_ORIGIN, referenceNumber: ref },
        { customerMap: new Map() },
      );
      expect(result.kind, `reference ${JSON.stringify(ref)}`).toBe('draft');
    }
  });
});
