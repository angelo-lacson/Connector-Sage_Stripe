/**
 * AR batch orchestration — the full pipeline for one batch window:
 *
 *   normalize → window-guard → claim → build → post → markPosted | release
 *
 * Composes ports only (PostingLedger, JournalPoster), so the same code runs
 * against the in-memory ledger + a fake poster in tests, the DynamoDB ledger +
 * dry-run Intacct client in staging, and the real thing in production.
 *
 * Failure policy is all-or-nothing per batch: any normalize error rejects the
 * whole batch before anything is claimed. Partial batches would post entries
 * that can never match the reference file line-for-line, and a wrong-but-
 * balanced JE is precisely the failure mode the parity gate exists to catch.
 *
 * Duplicate policy is per-line via the ledger: a replayed or overlapping
 * batch posts only its never-posted lines. `alreadyPending` lines are skipped
 * this run (an unfinished or crashed claim holds them) — persistent pendings
 * indicate a stuck claim and surface in the outcome for ops.
 *
 * Dry-run flows through the poster port: a poster that returns
 * `{ posted: false }` causes claims to be RELEASED, not marked posted, so a
 * dry-run leaves the ledger exactly as it found it while still exercising
 * normalize, claim and build for real.
 */

import { windowFor, type BatchWindow } from '../batching/window.js';
import { postingKey, type PostingLedger } from '../idempotency/posting-ledger.js';
import { buildArInvoiceJournal } from '../je-builder/ar-invoice.js';
import {
  normalizeStripeInvoice,
  type NormalizeConfig,
  type StripeInvoice,
} from '../normalize/stripe-invoice.js';
import type { ArInvoiceLineInput, JournalLine, TenantProfile } from '../types.js';

/** What the orchestrator needs from an Intacct client (or a stand-in). */
export interface JournalPoster {
  post(lines: readonly JournalLine[]): Promise<PostResult>;
}

export type PostResult =
  | { readonly posted: true; readonly intacctRef?: string | undefined }
  | { readonly posted: false };

export interface ArBatchDeps {
  readonly normalize: NormalizeConfig;
  /** Journal, accounts and location of the company being posted to. */
  readonly tenant: TenantProfile;
  readonly ledger: PostingLedger;
  readonly poster: JournalPoster;
}

export interface ArBatchOutcome {
  readonly windowId: string;
  /** False for a dry run or when every line was already posted/pending. */
  readonly posted: boolean;
  readonly intacctRef?: string;
  /** JE lines in the posted (or dry-run-built) entry. */
  readonly journalLineCount: number;
  readonly claimedLines: number;
  readonly alreadyPostedLines: number;
  /** Held by an unfinished claim — investigate if this persists across runs. */
  readonly alreadyPendingLines: number;
}

export class ArBatchError extends Error {
  override readonly name = 'ArBatchError';
  constructor(
    readonly code: 'BATCH_OUT_OF_WINDOW',
    message: string,
  ) {
    super(message);
  }
}

export async function runArBatch(
  invoices: readonly StripeInvoice[],
  window: BatchWindow,
  deps: ArBatchDeps,
): Promise<ArBatchOutcome> {
  // 1. Normalize everything up front — any error rejects the batch untouched.
  const inputs: ArInvoiceLineInput[] = invoices.flatMap((invoice) =>
    normalizeStripeInvoice(invoice, deps.normalize),
  );

  // 2. Guard against windowing bugs: every line must belong to this window.
  for (const input of inputs) {
    if (windowFor(input.invoiceDate).id !== window.id) {
      throw new ArBatchError(
        'BATCH_OUT_OF_WINDOW',
        `${input.stripeInvoiceId}/${input.stripeLineId}: invoice date ${input.invoiceDate} is not in ${window.id}`,
      );
    }
  }

  // 3. Claim; only never-seen lines proceed.
  // 'GL-AR' here is the logical *template* name in the idempotency key, not the
  // tenant's journal symbol — the key must stay stable if the symbol differs.
  const keyOf = (i: ArInvoiceLineInput): string => postingKey('GL-AR', i.stripeInvoiceId, i.stripeLineId);
  const claim = await deps.ledger.claim(inputs.map(keyOf), window.id);
  const claimedSet = new Set(claim.claimed);
  const toPost = inputs.filter((i) => claimedSet.has(keyOf(i)));

  const base = {
    windowId: window.id,
    claimedLines: claim.claimed.length,
    alreadyPostedLines: claim.alreadyPosted.length,
    alreadyPendingLines: claim.alreadyPending.length,
  };
  if (toPost.length === 0) {
    return { ...base, posted: false, journalLineCount: 0 };
  }

  // 4. Build and post; the ledger must end consistent with what Intacct saw.
  //
  // The build is inside the try deliberately. It throws on data it refuses to
  // post — a discount exceeding its line, for instance — and it sits *after*
  // the claim, so leaving it outside held the claim for ever. A held claim is
  // worse than a failure: the line reads as `alreadyPending`, so no retry will
  // ever pick it up again.
  let lines: readonly JournalLine[];
  let result: PostResult;
  try {
    lines = buildArInvoiceJournal(toPost, {
      postingDate: window.postingDate,
      description: window.description,
      tenant: deps.tenant,
    });
    result = await deps.poster.post(lines);
  } catch (error) {
    await deps.ledger.release(claim.claimed);
    throw error;
  }

  if (!result.posted) {
    // Dry run: leave the ledger as we found it.
    await deps.ledger.release(claim.claimed);
    return { ...base, posted: false, journalLineCount: lines.length };
  }

  // A missing ref still needs a deterministic value so a crashed-and-retried
  // markPosted stays idempotent rather than conflicting with itself.
  const ref = result.intacctRef ?? `unref:${window.id}`;
  await deps.ledger.markPosted(claim.claimed, ref);
  return { ...base, posted: true, intacctRef: ref, journalLineCount: lines.length };
}
