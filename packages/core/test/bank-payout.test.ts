import { describe, expect, it } from 'vitest';

import { windowFor } from '../src/batching/window.js';
import { buildBankPayoutJournal } from '../src/je-builder/bank-payout.js';
import { InMemoryPostingLedger, postingKey } from '../src/idempotency/posting-ledger.js';
import { bankPayoutKeys, runBankPayoutBatch } from '../src/orchestrate/bank-payout.js';
import type { JournalPoster, PostResult } from '../src/orchestrate/ar-batch.js';
import { ERO_AUTOHUB_PROFILE, type JournalLine, type PayoutMatch } from '../src/types.js';

const WINDOW = windowFor('2026-08-16');

const MATCH: PayoutMatch = {
  payout: { payoutId: 'po_1', amountCents: 100, arrivalDate: '2026-08-16' },
  deposit: { depositId: 'dep_1', amountCents: 100, postedDate: '2026-08-16', counterparty: 'STRIPE' },
};

class FakePoster implements JournalPoster {
  readonly batches: (readonly JournalLine[])[] = [];
  constructor(private readonly result: PostResult | Error = { posted: true, intacctRef: 'IJE-B' }) {}
  post(lines: readonly JournalLine[]): Promise<PostResult> {
    if (this.result instanceof Error) return Promise.reject(this.result);
    this.batches.push(lines);
    return Promise.resolve(this.result);
  }
}

describe('buildBankPayoutJournal', () => {
  it('is Dr 10000 / Cr 10022 with no customer or item', () => {
    const lines = buildBankPayoutJournal([MATCH], {
      postingDate: WINDOW.postingDate,
      description: 'JE to Record Stripe payout 2026-08-W3',
      tenant: ERO_AUTOHUB_PROFILE,
    });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      accountNo: '10000',
      debitCents: 100,
      creditCents: null,
      customerId: '',
      itemCode: '',
    });
    expect(lines[1]).toMatchObject({
      accountNo: '10022',
      debitCents: null,
      creditCents: 100,
    });
  });
});

describe('runBankPayoutBatch', () => {
  it('is GL-BANK#{payout}#{bank|wallet}', () => {
    expect(bankPayoutKeys('po_1')).toEqual([
      postingKey('GL-BANK', 'po_1', 'bank'),
      postingKey('GL-BANK', 'po_1', 'wallet'),
    ]);
  });

  it('posts matched payouts and records the Intacct ref', async () => {
    const ledger = new InMemoryPostingLedger();
    const poster = new FakePoster();
    const outcome = await runBankPayoutBatch([MATCH], 0, WINDOW, {
      tenant: ERO_AUTOHUB_PROFILE,
      ledger,
      poster,
    });
    expect(outcome).toMatchObject({ posted: true, reason: 'posted', claimedPayouts: 1, journalLineCount: 2 });
    expect(await ledger.get(postingKey('GL-BANK', 'po_1', 'bank'))).toMatchObject({
      state: 'posted',
      intacctRef: 'IJE-B',
    });
  });

  it('does not post when nothing matched', async () => {
    const outcome = await runBankPayoutBatch([], 1, WINDOW, {
      tenant: ERO_AUTOHUB_PROFILE,
      ledger: new InMemoryPostingLedger(),
      poster: new FakePoster(),
    });
    expect(outcome).toMatchObject({ posted: false, reason: 'no-matches', pendingMatch: 1 });
  });

  it('matches still, but skips the JE when the bank account is unnamed', async () => {
    const poster = new FakePoster();
    const outcome = await runBankPayoutBatch([MATCH], 0, WINDOW, {
      tenant: { ...ERO_AUTOHUB_PROFILE, bankAccount: undefined },
      ledger: new InMemoryPostingLedger(),
      poster,
    });
    expect(outcome.reason).toBe('no-bank-account');
    expect(poster.batches).toEqual([]);
  });

  it('dry-run releases claims', async () => {
    const ledger = new InMemoryPostingLedger();
    const outcome = await runBankPayoutBatch([MATCH], 0, WINDOW, {
      tenant: ERO_AUTOHUB_PROFILE,
      ledger,
      poster: new FakePoster({ posted: false }),
    });
    expect(outcome.reason).toBe('dry-run');
    expect(await ledger.get(postingKey('GL-BANK', 'po_1', 'bank'))).toBeUndefined();
  });
});
