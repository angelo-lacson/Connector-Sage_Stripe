import { describe, expect, it } from 'vitest';

import { windowFor } from '../src/batching/window.js';
import { InMemoryPostingLedger, postingKey } from '../src/idempotency/posting-ledger.js';
import {
  amountIsNet,
  EXCLUDED_CUSTOMER_ID,
  invoiceDateOfUtc,
  postEveryStatus,
  type StripeInvoice,
} from '../src/normalize/stripe-invoice.js';
import { runArBatch, type ArBatchDeps, type JournalPoster, type PostResult } from '../src/orchestrate/ar-batch.js';
import { ERO_AUTOHUB_PROFILE, type JournalLine } from '../src/types.js';

const WINDOW = windowFor('2025-12-29'); // 2025-12-W5

function invoice(id: string, lineIds: string[], created = Date.UTC(2025, 11, 29, 15) / 1000): StripeInvoice {
  return {
    id,
    customer: `cus_${id}`,
    customer_name: `Customer ${id}`,
    created,
    currency: 'usd',
    lines: {
      data: lineIds.map((lineId) => ({
        id: lineId,
        amount: 95000,
        currency: 'usd',
        discount_amounts: [{ amount: 44500 }],
        price: { id: 'price_1', product: 'prod_1' },
      })),
    },
  };
}

class FakePoster implements JournalPoster {
  readonly batches: (readonly JournalLine[])[] = [];
  constructor(private readonly result: PostResult | Error = { posted: true, intacctRef: 'IJE-1' }) {}
  post(lines: readonly JournalLine[]): Promise<PostResult> {
    if (this.result instanceof Error) return Promise.reject(this.result);
    this.batches.push(lines);
    return Promise.resolve(this.result);
  }
}

function deps(overrides: Partial<ArBatchDeps> = {}): ArBatchDeps {
  return {
    normalize: {
      itemMap: new Map([['price_1', 'PR-007']]),
      amountDerivation: amountIsNet,
      invoiceDateOf: invoiceDateOfUtc,
      invoiceStatusRule: postEveryStatus,
    },
    tenant: ERO_AUTOHUB_PROFILE,
    ledger: new InMemoryPostingLedger(),
    poster: new FakePoster(),
    ...overrides,
  };
}

describe('runArBatch', () => {
  it('runs the full pipeline: normalize, claim, build, post, markPosted', async () => {
    const ledger = new InMemoryPostingLedger();
    const poster = new FakePoster();
    const d = deps({ ledger, poster });

    const outcome = await runArBatch([invoice('in_a', ['il_1']), invoice('in_b', ['il_1'])], WINDOW, d);

    expect(outcome).toEqual({
      windowId: '2025-12-W5',
      posted: true,
      intacctRef: 'IJE-1',
      journalLineCount: 6, // 2 lines × (net + discount + gross)
      claimedLines: 2,
      alreadyPostedLines: 0,
      alreadyPendingLines: 0,
    });

    expect(poster.batches[0]![0]).toMatchObject({
      postingDate: '2025-12-31',
      description: 'JE to Record AR Stripe invoice Dec 29 to 31',
    });
    expect(await ledger.get(postingKey('GL-AR', 'in_a', 'il_1'))).toMatchObject({
      state: 'posted',
      intacctRef: 'IJE-1',
    });
  });

  it('a replayed batch posts nothing and reports why', async () => {
    const d = deps();
    await runArBatch([invoice('in_a', ['il_1'])], WINDOW, d);

    const replay = await runArBatch([invoice('in_a', ['il_1'])], WINDOW, d);
    expect(replay).toMatchObject({ posted: false, journalLineCount: 0, alreadyPostedLines: 1 });
    expect((d.poster as FakePoster).batches).toHaveLength(1); // only the first run posted
  });

  it('an overlapping batch posts only its novel lines', async () => {
    const d = deps();
    await runArBatch([invoice('in_a', ['il_1'])], WINDOW, d);

    const overlap = await runArBatch([invoice('in_a', ['il_1']), invoice('in_c', ['il_1'])], WINDOW, d);
    expect(overlap).toMatchObject({ posted: true, claimedLines: 1, alreadyPostedLines: 1, journalLineCount: 3 });
  });

  it('releases claims and rethrows when the poster fails, so a retry succeeds', async () => {
    const ledger = new InMemoryPostingLedger();
    const failing = deps({ ledger, poster: new FakePoster(new Error('intacct 500')) });

    await expect(runArBatch([invoice('in_a', ['il_1'])], WINDOW, failing)).rejects.toThrow('intacct 500');
    expect(await ledger.get(postingKey('GL-AR', 'in_a', 'il_1'))).toBeUndefined();

    const retry = deps({ ledger });
    expect(await runArBatch([invoice('in_a', ['il_1'])], WINDOW, retry)).toMatchObject({
      posted: true,
      claimedLines: 1,
    });
  });

  it('dry-run builds the entry but leaves the ledger untouched', async () => {
    const ledger = new InMemoryPostingLedger();
    const dry = deps({ ledger, poster: new FakePoster({ posted: false }) });

    const outcome = await runArBatch([invoice('in_a', ['il_1'])], WINDOW, dry);
    expect(outcome).toMatchObject({ posted: false, journalLineCount: 3, claimedLines: 1 });
    expect(await ledger.get(postingKey('GL-AR', 'in_a', 'il_1'))).toBeUndefined();

    // The real run afterwards is unimpeded.
    const real = deps({ ledger });
    expect(await runArBatch([invoice('in_a', ['il_1'])], WINDOW, real)).toMatchObject({ posted: true });
  });

  it('rejects a batch containing an out-of-window invoice before claiming anything', async () => {
    const ledger = new InMemoryPostingLedger();
    const d = deps({ ledger });
    const january = invoice('in_jan', ['il_1'], Date.UTC(2026, 0, 2, 12) / 1000);

    await expect(runArBatch([invoice('in_a', ['il_1']), january], WINDOW, d)).rejects.toMatchObject({
      name: 'ArBatchError',
      code: 'BATCH_OUT_OF_WINDOW',
    });
    expect(await ledger.get(postingKey('GL-AR', 'in_a', 'il_1'))).toBeUndefined();
  });

  it('skips excluded-customer invoices without posting them', async () => {
    const d = deps();
    const excluded = { ...invoice('in_x', ['il_1']), customer: EXCLUDED_CUSTOMER_ID };

    const outcome = await runArBatch([invoice('in_a', ['il_1']), excluded], WINDOW, d);
    expect(outcome).toMatchObject({ posted: true, claimedLines: 1, journalLineCount: 3 });
  });

  it('a normalize error rejects the whole batch untouched', async () => {
    const ledger = new InMemoryPostingLedger();
    const d = deps({ ledger });
    const bad = { ...invoice('in_bad', ['il_1']), currency: 'eur' };

    await expect(runArBatch([invoice('in_a', ['il_1']), bad], WINDOW, d)).rejects.toMatchObject({
      name: 'NormalizeError',
    });
    expect(await ledger.get(postingKey('GL-AR', 'in_a', 'il_1'))).toBeUndefined();
    expect((d.poster as FakePoster).batches).toHaveLength(0);
  });
});
