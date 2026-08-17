import { describe, expect, it } from 'vitest';

import { windowFor } from '../src/batching/window.js';
import { InMemoryPostingLedger, postingKey } from '../src/idempotency/posting-ledger.js';
import { buildBalanceControlJournal } from '../src/je-builder/balance-control.js';
import { runBalanceControl } from '../src/orchestrate/balance-control.js';
import type { JournalPoster, PostResult } from '../src/orchestrate/ar-batch.js';
import {
  ERO_AUTOHUB_PROFILE,
  JeBuildError,
  type BalanceSummary,
  type JournalLine,
  type TenantProfile,
} from '../src/types.js';

const WINDOW = windowFor('2025-12-29');

const TIED: BalanceSummary = {
  startingBalanceCents: 7756374,
  activityCents: 117583032,
  payoutsCents: -116592403,
  endingBalanceCents: 8747003,
};

const OFF: BalanceSummary = {
  ...TIED,
  endingBalanceCents: TIED.endingBalanceCents - 25,
};

class FakePoster implements JournalPoster {
  readonly batches: (readonly JournalLine[])[] = [];
  constructor(private readonly result: PostResult = { posted: true, intacctRef: 'IJE-B' }) {}
  post(lines: readonly JournalLine[]): Promise<PostResult> {
    this.batches.push(lines);
    return Promise.resolve(this.result);
  }
}

const WITH_CONTRA: TenantProfile = { ...ERO_AUTOHUB_PROFILE, balanceContraAccount: '69999' };

describe('buildBalanceControlJournal', () => {
  it('refuses to invent a JE when the contra is unset', () => {
    expect(() =>
      buildBalanceControlJournal(OFF, {
        postingDate: WINDOW.postingDate,
        description: 'x',
        tenant: ERO_AUTOHUB_PROFILE,
      }),
    ).toThrow(JeBuildError);
  });

  it('returns no lines when the residual is within a cent', () => {
    const lines = buildBalanceControlJournal(TIED, {
      postingDate: WINDOW.postingDate,
      description: 'x',
      tenant: WITH_CONTRA,
    });
    expect(lines).toEqual([]);
  });

  it('books the residual to 10022 vs the contra, never a bank cash account', () => {
    const lines = buildBalanceControlJournal(OFF, {
      postingDate: WINDOW.postingDate,
      description: 'x',
      tenant: WITH_CONTRA,
    });
    expect(lines.map((l) => [l.accountNo, l.debitCents, l.creditCents])).toEqual([
      ['69999', 25, null],
      ['10022', null, 25],
    ]);
    expect(lines.every((l) => !/^100(0[0-9]|1[0-9]|20)$/.test(l.accountNo))).toBe(true);
  });
});

describe('runBalanceControl', () => {
  it('stores in-tolerance without claiming', async () => {
    const ledger = new InMemoryPostingLedger();
    const poster = new FakePoster();
    const outcome = await runBalanceControl(TIED, WINDOW, { tenant: WITH_CONTRA, ledger, poster });
    expect(outcome).toMatchObject({ posted: false, reason: 'in-tolerance', residualCents: 0 });
    expect(poster.batches).toHaveLength(0);
    expect(await ledger.get(postingKey('GL-BALANCE', WINDOW.id, 'control'))).toBeUndefined();
  });

  it('does not post when the contra is unset', async () => {
    const poster = new FakePoster();
    const outcome = await runBalanceControl(OFF, WINDOW, {
      tenant: ERO_AUTOHUB_PROFILE,
      ledger: new InMemoryPostingLedger(),
      poster,
    });
    expect(outcome).toMatchObject({ posted: false, reason: 'no-contra', residualCents: 25 });
    expect(poster.batches).toHaveLength(0);
  });

  it('posts and marks the control key when over threshold with a contra', async () => {
    const ledger = new InMemoryPostingLedger();
    const outcome = await runBalanceControl(OFF, WINDOW, {
      tenant: WITH_CONTRA,
      ledger,
      poster: new FakePoster(),
    });
    expect(outcome).toMatchObject({ posted: true, reason: 'posted', journalLineCount: 2 });
    expect(await ledger.get(postingKey('GL-BALANCE', WINDOW.id, 'control'))).toMatchObject({ state: 'posted' });
  });
});
