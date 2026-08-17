import { describe, expect, it } from 'vitest';

import { InMemoryPostingLedger, postingKey } from '../src/idempotency/posting-ledger.js';
import {
  cashApplyKey,
  laterIsoDate,
  runCashApply,
  type CashApplyPoster,
  type CashApplyRequest,
} from '../src/orchestrate/cash-apply.js';

const REQUEST: CashApplyRequest = {
  stripeInvoiceId: 'in_legb',
  sageInvoiceId: '66',
  customerId: 'cus_V4236UthgoMmrv',
  amountCents: 100,
  receivedDate: '2026-08-16',
  cashGlAccount: '10000',
  paymentMethod: 'creditCard',
};

class FakePoster implements CashApplyPoster {
  readonly calls: CashApplyRequest[] = [];
  constructor(
    private readonly result: Awaited<ReturnType<CashApplyPoster['apply']>> | Error = {
      posted: true,
      intacctRef: 'PAY-1',
    },
  ) {}
  apply(request: CashApplyRequest): Promise<Awaited<ReturnType<CashApplyPoster['apply']>>> {
    if (this.result instanceof Error) return Promise.reject(this.result);
    this.calls.push(request);
    return Promise.resolve(this.result);
  }
}

describe('runCashApply', () => {
  it('clamps the receipt date to the later of paid-on and Sage invoice date', () => {
    expect(laterIsoDate('2026-08-16', '2026-08-17')).toBe('2026-08-17');
    expect(laterIsoDate('2026-08-18', '2026-08-17')).toBe('2026-08-18');
  });

  it('is SAGE-CASH#{stripe invoice}#apply', () => {
    expect(cashApplyKey('in_legb')).toBe(postingKey('SAGE-CASH', 'in_legb', 'apply'));
  });

  it('posts and records the Intacct payment ref', async () => {
    const ledger = new InMemoryPostingLedger();
    const poster = new FakePoster();
    const outcome = await runCashApply(REQUEST, { ledger, poster });
    expect(outcome).toMatchObject({ posted: true, reason: 'posted', intacctRef: 'PAY-1' });
    expect(poster.calls).toHaveLength(1);
    expect(await ledger.get(cashApplyKey('in_legb'))).toMatchObject({
      state: 'posted',
      intacctRef: 'PAY-1',
    });
  });

  it('does not post a second time', async () => {
    const ledger = new InMemoryPostingLedger();
    const poster = new FakePoster();
    await runCashApply(REQUEST, { ledger, poster });
    const again = await runCashApply(REQUEST, { ledger, poster });
    expect(again.reason).toBe('already-posted');
    expect(poster.calls).toHaveLength(1);
  });

  it('dry-run releases the claim', async () => {
    const ledger = new InMemoryPostingLedger();
    const outcome = await runCashApply(REQUEST, {
      ledger,
      poster: new FakePoster({ posted: false, payload: { dry: true } }),
    });
    expect(outcome.reason).toBe('dry-run');
    expect(await ledger.get(cashApplyKey('in_legb'))).toBeUndefined();
  });

  it('skips when the cash account is unnamed', async () => {
    const poster = new FakePoster();
    const outcome = await runCashApply(
      { ...REQUEST, cashGlAccount: '' },
      { ledger: new InMemoryPostingLedger(), poster },
    );
    expect(outcome.reason).toBe('no-cash-account');
    expect(poster.calls).toEqual([]);
  });
});
