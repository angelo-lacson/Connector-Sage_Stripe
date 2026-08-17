import { describe, expect, it } from 'vitest';

import { windowFor } from '../src/batching/window.js';
import { InMemoryPostingLedger, postingKey } from '../src/idempotency/posting-ledger.js';
import { activityKeys, runActivityBatch, type ActivityBatchDeps } from '../src/orchestrate/activity-batch.js';
import type { JournalPoster, PostResult } from '../src/orchestrate/ar-batch.js';
import { ERO_AUTOHUB_PROFILE, type ActivitySettlementInput, type JournalLine } from '../src/types.js';

const WINDOW = windowFor('2026-08-16');

function settlement(id: string, over: Partial<ActivitySettlementInput> = {}): ActivitySettlementInput {
  return {
    balanceTransactionId: id,
    customerId: 'cus_a',
    customerName: 'A',
    category: 'charge',
    createdDate: '2026-08-16',
    grossCents: 1000,
    feeCents: 59,
    ...over,
  };
}

class FakePoster implements JournalPoster {
  readonly batches: (readonly JournalLine[])[] = [];
  constructor(private readonly result: PostResult | Error = { posted: true, intacctRef: 'IJE-A' }) {}
  post(lines: readonly JournalLine[]): Promise<PostResult> {
    if (this.result instanceof Error) return Promise.reject(this.result);
    this.batches.push(lines);
    return Promise.resolve(this.result);
  }
}

function deps(overrides: Partial<ActivityBatchDeps> = {}): ActivityBatchDeps {
  return {
    tenant: ERO_AUTOHUB_PROFILE,
    ledger: new InMemoryPostingLedger(),
    poster: new FakePoster(),
    ...overrides,
  };
}

describe('activityKeys', () => {
  it('is GL-ACTIVITY#{bt}#{ar|fee|wallet} — never a charge id', () => {
    expect(activityKeys('txn_1')).toEqual([
      'GL-ACTIVITY#txn_1#ar',
      'GL-ACTIVITY#txn_1#fee',
      'GL-ACTIVITY#txn_1#wallet',
    ]);
    expect(postingKey('GL-ACTIVITY', 'txn_1', 'ar')).not.toContain('ch_');
  });
});

describe('runActivityBatch', () => {
  it('claims three keys, posts, and marks them', async () => {
    const ledger = new InMemoryPostingLedger();
    const poster = new FakePoster();
    const outcome = await runActivityBatch([settlement('txn_1')], WINDOW, 'charge-fallback', deps({ ledger, poster }));

    expect(outcome).toMatchObject({
      windowId: WINDOW.id,
      source: 'charge-fallback',
      posted: true,
      intacctRef: 'IJE-A',
      claimedSettlements: 1,
      journalLineCount: 3,
    });
    expect(poster.batches[0]?.[0]).toMatchObject({
      postingDate: WINDOW.postingDate,
      description: 'JE to Record Stripe activity Aug 10 to 16',
    });
    expect(await ledger.get(postingKey('GL-ACTIVITY', 'txn_1', 'ar'))).toMatchObject({ state: 'posted' });
  });

  it('a replay posts nothing', async () => {
    const d = deps();
    await runActivityBatch([settlement('txn_1')], WINDOW, 'itemized-report', d);
    const replay = await runActivityBatch([settlement('txn_1')], WINDOW, 'itemized-report', d);
    expect(replay).toMatchObject({ posted: false, alreadyPostedSettlements: 1, journalLineCount: 0 });
    expect((d.poster as FakePoster).batches).toHaveLength(1);
  });

  it('dry-run releases claims', async () => {
    const ledger = new InMemoryPostingLedger();
    const outcome = await runActivityBatch(
      [settlement('txn_1')],
      WINDOW,
      'charge-fallback',
      deps({ ledger, poster: new FakePoster({ posted: false }) }),
    );
    expect(outcome).toMatchObject({ posted: false, journalLineCount: 3 });
    expect(await ledger.get(postingKey('GL-ACTIVITY', 'txn_1', 'ar'))).toBeUndefined();
  });

  it('releases and rethrows when the poster fails', async () => {
    const ledger = new InMemoryPostingLedger();
    await expect(
      runActivityBatch(
        [settlement('txn_1')],
        WINDOW,
        'charge-fallback',
        deps({ ledger, poster: new FakePoster(new Error('intacct 500')) }),
      ),
    ).rejects.toThrow('intacct 500');
    expect(await ledger.get(postingKey('GL-ACTIVITY', 'txn_1', 'wallet'))).toBeUndefined();
  });
});
