import { describe, expect, it } from 'vitest';

import {
  isJeTiming,
  postsArOnInvoiceFinalized,
  postsArOnInvoicePaid,
} from '../src/timing.js';

describe('JE timing', () => {
  it('accepts the three tenant values and rejects anything else', () => {
    expect(isJeTiming('on_finalized')).toBe(true);
    expect(isJeTiming('on_paid')).toBe(true);
    expect(isJeTiming('weekly_batch')).toBe(true);
    expect(isJeTiming('on_finalised')).toBe(false);
    expect(isJeTiming('')).toBe(false);
  });

  it('posts AR on finalized only for Emergence, on paid only for TUT', () => {
    expect(postsArOnInvoiceFinalized('on_finalized')).toBe(true);
    expect(postsArOnInvoiceFinalized('on_paid')).toBe(false);
    expect(postsArOnInvoiceFinalized('weekly_batch')).toBe(false);

    expect(postsArOnInvoicePaid('on_paid')).toBe(true);
    expect(postsArOnInvoicePaid('on_finalized')).toBe(false);
    expect(postsArOnInvoicePaid('weekly_batch')).toBe(false);
  });
});
