/**
 * Bank payout batch — claim → build → post → markPosted | release.
 *
 * Identity is the Stripe payout id:
 *
 *   GL-BANK#{payout_id}#{bank|wallet}
 *
 * A payout is included only when both legs are newly claimed. Unmatched
 * payouts never reach this function (they stay pending_match). Dry-run
 * releases claims, matching `runActivityBatch`.
 */

import type { BatchWindow } from '../batching/window.js';
import { postingKey, type PostingLedger } from '../idempotency/posting-ledger.js';
import { buildBankPayoutJournal } from '../je-builder/bank-payout.js';
import type { PayoutMatch, TenantProfile } from '../types.js';
import type { JournalPoster, PostResult } from './ar-batch.js';

export const BANK_LEGS = ['bank', 'wallet'] as const;

export function bankPayoutKeys(payoutId: string): readonly string[] {
  return BANK_LEGS.map((leg) => postingKey('GL-BANK', payoutId, leg));
}

export interface BankPayoutDeps {
  readonly tenant: TenantProfile;
  readonly ledger: PostingLedger;
  readonly poster: JournalPoster;
}

export interface BankPayoutOutcome {
  readonly windowId: string;
  readonly posted: boolean;
  readonly reason:
    | 'posted'
    | 'dry-run'
    | 'no-matches'
    | 'no-bank-account'
    | 'already-posted'
    | 'already-pending';
  readonly intacctRef?: string;
  readonly journalLineCount: number;
  readonly matched: number;
  readonly claimedPayouts: number;
  readonly alreadyPostedPayouts: number;
  readonly pendingMatch: number;
}

export async function runBankPayoutBatch(
  matches: readonly PayoutMatch[],
  pendingMatchCount: number,
  window: BatchWindow,
  deps: BankPayoutDeps,
): Promise<BankPayoutOutcome> {
  const bank = deps.tenant.bankAccount?.trim() ?? '';
  const base = {
    windowId: window.id,
    matched: matches.length,
    pendingMatch: pendingMatchCount,
    journalLineCount: 0,
    claimedPayouts: 0,
    alreadyPostedPayouts: 0,
  };

  if (bank === '') {
    return { ...base, posted: false, reason: 'no-bank-account' };
  }
  if (matches.length === 0) {
    return { ...base, posted: false, reason: 'no-matches' };
  }

  const allKeys = matches.flatMap((row) => [...bankPayoutKeys(row.payout.payoutId)]);
  const claim = await deps.ledger.claim(allKeys, window.id);
  const claimedSet = new Set(claim.claimed);
  const postedSet = new Set(claim.alreadyPosted);
  const pendingSet = new Set(claim.alreadyPending);

  const toPost: PayoutMatch[] = [];
  const claimedForPost: string[] = [];
  const releaseMixed: string[] = [];
  let alreadyPostedPayouts = 0;

  for (const row of matches) {
    const keys = bankPayoutKeys(row.payout.payoutId);
    const novel = keys.filter((k) => claimedSet.has(k));
    const posted = keys.filter((k) => postedSet.has(k));
    const pending = keys.filter((k) => pendingSet.has(k));
    if (posted.length === keys.length) {
      alreadyPostedPayouts += 1;
      continue;
    }
    if (pending.length > 0 || (novel.length > 0 && novel.length < keys.length)) {
      releaseMixed.push(...novel);
      continue;
    }
    toPost.push(row);
    claimedForPost.push(...novel);
  }

  if (releaseMixed.length > 0) await deps.ledger.release(releaseMixed);

  if (toPost.length === 0) {
    if (claimedForPost.length > 0) await deps.ledger.release(claimedForPost);
    return {
      ...base,
      posted: false,
      reason: alreadyPostedPayouts > 0 ? 'already-posted' : 'already-pending',
      alreadyPostedPayouts,
    };
  }

  const lines = buildBankPayoutJournal(toPost, {
    postingDate: window.postingDate,
    description: `JE to Record Stripe payout ${window.id}`,
    tenant: deps.tenant,
  });

  let result: PostResult;
  try {
    result = await deps.poster.post(lines);
  } catch (error) {
    await deps.ledger.release(claimedForPost);
    throw error;
  }

  if (!result.posted) {
    await deps.ledger.release(claimedForPost);
    return {
      ...base,
      posted: false,
      reason: 'dry-run',
      journalLineCount: lines.length,
      claimedPayouts: toPost.length,
      alreadyPostedPayouts,
    };
  }

  const ref = result.intacctRef ?? `unref:bank:${window.id}`;
  await deps.ledger.markPosted(claimedForPost, ref);
  return {
    ...base,
    posted: true,
    reason: 'posted',
    intacctRef: ref,
    journalLineCount: lines.length,
    claimedPayouts: toPost.length,
    alreadyPostedPayouts,
  };
}
