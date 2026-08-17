import { describe, expect, it } from 'vitest';

import {
  InMemoryPostingLedger,
  LedgerError,
  postingKey,
} from '../src/idempotency/posting-ledger.js';

const K1 = postingKey('GL-AR', 'in_a', 'il_1');
const K2 = postingKey('GL-AR', 'in_a', 'il_2');
const K3 = postingKey('GL-AR', 'in_b', 'il_1');

describe('postingKey', () => {
  it('is (template, invoice, line) — spec §4', () => {
    expect(K1).toBe('GL-AR#in_a#il_1');
    expect(postingKey('GL-ACTIVITY', 'txn_1', 'ar')).toBe('GL-ACTIVITY#txn_1#ar');
    expect(postingKey('GL-BALANCE', '2026-08-W3', 'control')).toBe('GL-BALANCE#2026-08-W3#control');
    expect(postingKey('GL-BANK', 'po_1', 'bank')).toBe('GL-BANK#po_1#bank');
    expect(postingKey('SAGE-CASH', 'in_a', 'apply')).toBe('SAGE-CASH#in_a#apply');
  });

  it('distinguishes same line id across invoices', () => {
    expect(K1).not.toBe(K3);
  });

  it('rejects empty parts and the delimiter', () => {
    expect(() => postingKey('GL-AR', '', 'il_1')).toThrow(LedgerError);
    expect(() => postingKey('GL-AR', 'in#sneaky', 'il_1')).toThrow(LedgerError);
  });
});

describe('InMemoryPostingLedger', () => {
  it('claims novel keys and reports duplicates by state', async () => {
    const ledger = new InMemoryPostingLedger();

    expect(await ledger.claim([K1, K2], '2025-12-W5')).toEqual({
      claimed: [K1, K2],
      alreadyPending: [],
      alreadyPosted: [],
    });

    await ledger.markPosted([K1], 'IJE-100');

    // A replayed batch: K1 posted, K2 still pending, K3 novel.
    expect(await ledger.claim([K1, K2, K3], '2025-12-W5')).toEqual({
      claimed: [K3],
      alreadyPending: [K2],
      alreadyPosted: [K1],
    });
  });

  it('records the claiming window and the Intacct reference', async () => {
    const ledger = new InMemoryPostingLedger();
    await ledger.claim([K1], '2025-12-W5');
    await ledger.markPosted([K1], 'IJE-100');
    expect(await ledger.get(K1)).toEqual({
      key: K1,
      state: 'posted',
      windowId: '2025-12-W5',
      intacctRef: 'IJE-100',
    });
  });

  it('markPosted is idempotent for the same reference, conflicts on a different one', async () => {
    const ledger = new InMemoryPostingLedger();
    await ledger.claim([K1], '2025-12-W5');
    await ledger.markPosted([K1], 'IJE-100');

    await expect(ledger.markPosted([K1], 'IJE-100')).resolves.toBeUndefined();
    await expect(ledger.markPosted([K1], 'IJE-999')).rejects.toMatchObject({
      name: 'LedgerError',
      code: 'LEDGER_REF_CONFLICT',
    });
  });

  it('rejects markPosted on an unclaimed key', async () => {
    const ledger = new InMemoryPostingLedger();
    await expect(ledger.markPosted([K1], 'IJE-100')).rejects.toMatchObject({
      code: 'LEDGER_UNKNOWN_KEY',
    });
  });

  it('release makes pending keys claimable again — the failed-post path', async () => {
    const ledger = new InMemoryPostingLedger();
    await ledger.claim([K1, K2], '2025-12-W5');
    await ledger.release([K1, K2]);

    const retry = await ledger.claim([K1, K2], '2025-12-W5');
    expect(retry.claimed).toEqual([K1, K2]);
  });

  it('release never un-posts, and ignores unknown keys', async () => {
    const ledger = new InMemoryPostingLedger();
    await ledger.claim([K1], '2025-12-W5');
    await ledger.markPosted([K1], 'IJE-100');

    await expect(ledger.release([K1])).rejects.toMatchObject({ code: 'LEDGER_ALREADY_POSTED' });
    await expect(ledger.release([K2])).resolves.toBeUndefined();
    expect(await ledger.get(K1)).toMatchObject({ state: 'posted' });
  });

  it('supports the full batch lifecycle: claim, fail, release, reclaim, post', async () => {
    const ledger = new InMemoryPostingLedger();

    const first = await ledger.claim([K1, K2, K3], '2025-12-W5');
    expect(first.claimed).toHaveLength(3);
    await ledger.release(first.claimed); // Intacct rejected the batch

    const second = await ledger.claim([K1, K2, K3], '2025-12-W5');
    expect(second.claimed).toHaveLength(3);
    await ledger.markPosted(second.claimed, 'IJE-101');

    const third = await ledger.claim([K1, K2, K3], '2025-12-W5');
    expect(third).toEqual({ claimed: [], alreadyPending: [], alreadyPosted: [K1, K2, K3] });
  });
});
