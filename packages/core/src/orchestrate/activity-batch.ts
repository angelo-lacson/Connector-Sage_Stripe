/**
 * Activity batch — claim → build → post → markPosted | release.
 *
 * Identity is the Stripe balance transaction id, never the charge id: a
 * charge.succeeded and its later refund are two BTs, and mixing ids would
 * double-post. Each settlement claims three keys:
 *
 *   GL-ACTIVITY#{balance_transaction_id}#{ar|fee|wallet}
 *
 * A settlement is included only when every key is newly claimed. Mixed
 * posted/novel keys would emit an unbalanced fragment of a triplet, so those
 * are skipped and any fresh claims for that settlement are released.
 *
 * Dry-run: poster returns `{ posted: false }` → claims released, ledger
 * untouched — same contract as `runArBatch`.
 */

import type { BatchWindow } from '../batching/window.js';
import { postingKey, type PostingLedger } from '../idempotency/posting-ledger.js';
import { buildActivityJournal } from '../je-builder/activity.js';
import type { ActivitySettlementInput, TenantProfile } from '../types.js';
import type { JournalPoster, PostResult } from './ar-batch.js';

export const ACTIVITY_LEGS = ['ar', 'fee', 'wallet'] as const;
export type ActivityLedgerLeg = (typeof ACTIVITY_LEGS)[number];

export function activityKeys(balanceTransactionId: string): readonly string[] {
  return ACTIVITY_LEGS.map((leg) => postingKey('GL-ACTIVITY', balanceTransactionId, leg));
}

export interface ActivityBatchDeps {
  readonly tenant: TenantProfile;
  readonly ledger: PostingLedger;
  readonly poster: JournalPoster;
}

export interface ActivityBatchOutcome {
  readonly windowId: string;
  readonly source: 'itemized-report' | 'charge-fallback';
  readonly posted: boolean;
  readonly intacctRef?: string;
  readonly journalLineCount: number;
  readonly claimedSettlements: number;
  readonly alreadyPostedSettlements: number;
  readonly alreadyPendingSettlements: number;
  readonly skippedMixedSettlements: number;
}

export async function runActivityBatch(
  settlements: readonly ActivitySettlementInput[],
  window: BatchWindow,
  source: ActivityBatchOutcome['source'],
  deps: ActivityBatchDeps,
): Promise<ActivityBatchOutcome> {
  const byBt = new Map<string, ActivitySettlementInput>();
  for (const settlement of settlements) {
    byBt.set(settlement.balanceTransactionId, settlement);
  }
  const unique = [...byBt.values()];
  const allKeys = unique.flatMap((s) => [...activityKeys(s.balanceTransactionId)]);
  const claim = allKeys.length === 0
    ? { claimed: [] as string[], alreadyPosted: [] as string[], alreadyPending: [] as string[] }
    : await deps.ledger.claim(allKeys, window.id);

  const claimedSet = new Set(claim.claimed);
  const postedSet = new Set(claim.alreadyPosted);
  const pendingSet = new Set(claim.alreadyPending);

  const toPost: ActivitySettlementInput[] = [];
  const claimedForPost: string[] = [];
  const releaseMixed: string[] = [];
  let alreadyPostedSettlements = 0;
  let alreadyPendingSettlements = 0;
  let skippedMixedSettlements = 0;

  for (const settlement of unique) {
    const keys = activityKeys(settlement.balanceTransactionId);
    const novel = keys.filter((k) => claimedSet.has(k));
    const posted = keys.filter((k) => postedSet.has(k));
    const pending = keys.filter((k) => pendingSet.has(k));

    if (novel.length === keys.length) {
      toPost.push(settlement);
      claimedForPost.push(...keys);
      continue;
    }
    if (posted.length === keys.length) {
      alreadyPostedSettlements += 1;
      continue;
    }
    if (pending.length > 0 && novel.length === 0 && posted.length === 0) {
      alreadyPendingSettlements += 1;
      continue;
    }
    skippedMixedSettlements += 1;
    releaseMixed.push(...novel);
  }

  const base = {
    windowId: window.id,
    source,
    claimedSettlements: toPost.length,
    alreadyPostedSettlements,
    alreadyPendingSettlements,
    skippedMixedSettlements,
  };

  if (releaseMixed.length > 0) {
    await deps.ledger.release(releaseMixed);
  }

  if (toPost.length === 0) {
    return { ...base, posted: false, journalLineCount: 0 };
  }

  const lines = buildActivityJournal(toPost, {
    postingDate: window.postingDate,
    description: activityDescription(window),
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
    return { ...base, posted: false, journalLineCount: lines.length };
  }

  const ref = result.intacctRef ?? `unref:activity:${window.id}`;
  await deps.ledger.markPosted(claimedForPost, ref);
  return { ...base, posted: true, intacctRef: ref, journalLineCount: lines.length };
}

export function activityDescription(window: BatchWindow): string {
  const start = window.start.slice(8).replace(/^0/, '');
  const end = window.end.slice(8).replace(/^0/, '');
  const month = MONTH_ABBREV[Number(window.start.slice(5, 7)) - 1] ?? window.start.slice(5, 7);
  return `JE to Record Stripe activity ${month} ${start} to ${end}`;
}

const MONTH_ABBREV = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
] as const;
