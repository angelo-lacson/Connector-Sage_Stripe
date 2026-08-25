import { describe, expect, it, vi } from 'vitest';

import { InMemoryPostingLedger, postingKey } from '../src/idempotency/posting-ledger.js';
import { runVoidReverse, VOID_REVERSE_WINDOW } from '../src/orchestrate/void-reverse.js';

const INV = 'in_voided';

const poster = (posted = true) => ({
  reverse: vi.fn(async (what: 'invoice' | 'payment') => ({
    posted,
    intacctRef: posted ? `rev-${what}` : undefined,
  })),
});

const deps = (over: Record<string, unknown> = {}) => ({
  ledger: new InMemoryPostingLedger(),
  poster: poster(),
  sageInvoiceKey: '655',
  dateReversed: '2026-08-25',
  ...over,
});

describe('void → reverse', () => {
  it('does nothing when the invoice never reached Sage', async () => {
    const d = deps({ sageInvoiceKey: undefined });
    const out = await runVoidReverse(INV, d);
    expect(out).toEqual({ reversed: false, reason: 'not-replicated' });
    expect(d.poster.reverse).not.toHaveBeenCalled();
  });

  it('reverses an unpaid invoice', async () => {
    const d = deps();
    const out = await runVoidReverse(INV, d);
    expect(out).toEqual({ reversed: true, invoiceReversalRef: 'rev-invoice' });
    expect(d.poster.reverse).toHaveBeenCalledTimes(1);
    expect(d.poster.reverse).toHaveBeenCalledWith('invoice', expect.objectContaining({ recordNo: '655' }));
  });

  // Sage refuses to reverse an invoice with cash still applied, so the order
  // is not cosmetic — getting it wrong fails after the first call has landed.
  it('reverses the payment before the invoice', async () => {
    const d = deps({ sagePaymentKey: '680' });
    const out = await runVoidReverse(INV, d);
    expect(out).toEqual({
      reversed: true,
      invoiceReversalRef: 'rev-invoice',
      paymentReversalRef: 'rev-payment',
    });
    expect(d.poster.reverse.mock.calls.map((c) => c[0])).toEqual(['payment', 'invoice']);
  });

  // Stripe retries for up to three days. A second reversal balances, so
  // nothing downstream would notice it — which is why the guard is here.
  it('refuses to reverse the same invoice twice', async () => {
    const ledger = new InMemoryPostingLedger();
    const first = deps({ ledger });
    expect((await runVoidReverse(INV, first)).reversed).toBe(true);

    const second = deps({ ledger });
    const out = await runVoidReverse(INV, second);
    expect(out).toEqual({ reversed: false, reason: 'already-reversed' });
    expect(second.poster.reverse).not.toHaveBeenCalled();
  });

  it('claims nothing on a dry run, so a real run can still reverse', async () => {
    const ledger = new InMemoryPostingLedger();
    const dry = deps({ ledger, poster: poster(false) });
    expect(await runVoidReverse(INV, dry)).toEqual({ reversed: false, reason: 'dry-run' });

    const live = deps({ ledger });
    expect((await runVoidReverse(INV, live)).reversed).toBe(true);
  });

  it('releases its claim when Sage rejects the reversal', async () => {
    const ledger = new InMemoryPostingLedger();
    const failing = {
      ...deps({ ledger }),
      poster: { reverse: vi.fn(async () => { throw new Error('AR-0451 period closed'); }) },
    };
    await expect(runVoidReverse(INV, failing)).rejects.toThrow(/AR-0451/);

    // A rejected reversal must be retryable — otherwise a closed-period error
    // would permanently strand the void.
    const retry = deps({ ledger });
    expect((await runVoidReverse(INV, retry)).reversed).toBe(true);
  });

  it('keys the ledger under SAGE-REVERSE', async () => {
    const ledger = new InMemoryPostingLedger();
    await runVoidReverse(INV, deps({ ledger }));
    const record = await ledger.get(postingKey('SAGE-REVERSE', INV, 'invoice'));
    expect(record?.state).toBe('posted');
    expect(record?.windowId).toBe(VOID_REVERSE_WINDOW);
  });
});
