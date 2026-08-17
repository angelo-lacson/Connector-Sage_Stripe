/**
 * Balance-control batch. Computes Stripe's identity
 * `opening + activity + payouts = closing` (signed payouts) and posts a JE
 * only when |residual| exceeds the threshold *and* a contra account is named.
 *
 * No contra → store the residual, do not invent an account. In-tolerance →
 * nothing to post. Identity key: `GL-BALANCE#{windowId}#control`.
 */

import type { BatchWindow } from '../batching/window.js';
import { postingKey, type PostingLedger } from '../idempotency/posting-ledger.js';
import {
  DEFAULT_BALANCE_THRESHOLD_CENTS,
  buildBalanceControlJournal,
} from '../je-builder/balance-control.js';
import {
  balanceResidualCents,
  type BalanceSummary,
  type TenantProfile,
} from '../types.js';
import type { JournalPoster, PostResult } from './ar-batch.js';

export function balanceControlKey(windowId: string): string {
  return postingKey('GL-BALANCE', windowId, 'control');
}

export interface BalanceControlDeps {
  readonly tenant: TenantProfile;
  readonly ledger: PostingLedger;
  readonly poster: JournalPoster;
  readonly thresholdCents?: number;
}

export interface BalanceControlOutcome {
  readonly windowId: string;
  readonly posted: boolean;
  readonly reason:
    | 'posted'
    | 'in-tolerance'
    | 'no-contra'
    | 'already-posted'
    | 'already-pending'
    | 'dry-run';
  readonly residualCents: number;
  readonly summary: BalanceSummary;
  readonly intacctRef?: string;
  readonly journalLineCount: number;
}

export async function runBalanceControl(
  summary: BalanceSummary,
  window: BatchWindow,
  deps: BalanceControlDeps,
): Promise<BalanceControlOutcome> {
  const residualCents = balanceResidualCents(summary);
  const threshold = deps.thresholdCents ?? DEFAULT_BALANCE_THRESHOLD_CENTS;
  const contra = deps.tenant.balanceContraAccount?.trim() ?? '';

  const base = {
    windowId: window.id,
    residualCents,
    summary,
    journalLineCount: 0,
  };

  if (Math.abs(residualCents) <= threshold) {
    return { ...base, posted: false, reason: 'in-tolerance' };
  }
  if (contra === '') {
    return { ...base, posted: false, reason: 'no-contra' };
  }

  const key = balanceControlKey(window.id);
  const claim = await deps.ledger.claim([key], window.id);
  if (claim.alreadyPosted.length > 0) {
    return { ...base, posted: false, reason: 'already-posted' };
  }
  if (claim.alreadyPending.length > 0) {
    return { ...base, posted: false, reason: 'already-pending' };
  }

  const lines = buildBalanceControlJournal(summary, {
    postingDate: window.postingDate,
    description: `JE to Record Stripe balance control ${window.id}`,
    tenant: deps.tenant,
  }, { thresholdCents: threshold });

  let result: PostResult;
  try {
    result = await deps.poster.post(lines);
  } catch (error) {
    await deps.ledger.release([key]);
    throw error;
  }

  if (!result.posted) {
    await deps.ledger.release([key]);
    return { ...base, posted: false, reason: 'dry-run', journalLineCount: lines.length };
  }

  const ref = result.intacctRef ?? `unref:balance:${window.id}`;
  await deps.ledger.markPosted([key], ref);
  return { ...base, posted: true, reason: 'posted', intacctRef: ref, journalLineCount: lines.length };
}
