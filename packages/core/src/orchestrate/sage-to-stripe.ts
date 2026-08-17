/**
 * Sage → Stripe collection — one Sage AR invoice becomes one Stripe invoice
 * that the customer can pay (hosted invoice URL).
 *
 *   normalize → claim → create → markPosted | release
 *
 * Per-invoice, not all-or-nothing: a poll of twenty Sage invoices must not
 * lose nineteen because one customer is unmapped. Failures are recorded on
 * the outcome and the rest continue (capped concurrency so Stripe is not
 * stampeded).
 *
 * Idempotency reuses the posting ledger with template `SAGE-STRIPE`. The
 * destination reference stored on `markPosted` is the Stripe invoice id
 * (`in_…`), not an Intacct JE key. After Stripe create, the Stripe id is
 * written back onto the Sage AR invoice (the Apps Script wrote it to the Sheet).
 * A second worker that sees `alreadyPending` waits for `markPosted` instead of
 * creating again (Queue collection overlapping the Intacct webhook). Stripe's
 * Idempotency-Key still covers a crash-between-create-and-markPosted: if the
 * wait times out, create is retried with the same key.
 *
 * Dry-run flows through the poster: `{ created: false }` releases the claim
 * so the ledger is untouched, matching `runArBatch`.
 */

import { postingKey, type LedgerRecord, type PostingLedger } from '../idempotency/posting-ledger.js';
import {
  normalizeSageInvoice,
  SageNormalizeError,
  type SageArInvoice,
  type SageNormalizeConfig,
  type StripeCollectionDraft,
} from '../normalize/sage-invoice.js';

/** Synthetic ledger window — this flow is not weekly-batched. */
export const SAGE_TO_STRIPE_WINDOW = 'sage-to-stripe';

export type StripeCollectResult =
  | {
      readonly created: true;
      readonly stripeInvoiceId: string;
      readonly hostedInvoiceUrl?: string;
    }
  | { readonly created: false; readonly payload: unknown };

/** What the orchestrator needs from a Stripe invoice client (or a stand-in). */
export interface StripeInvoicePoster {
  create(draft: StripeCollectionDraft): Promise<StripeCollectResult>;
}

/** Echo the Stripe invoice id onto the Sage AR record (Apps Script write-back). */
export interface SageStripeWriteBack {
  recordStripeInvoiceId(sageInvoiceId: string, stripeInvoiceId: string): Promise<void>;
}

export interface SageToStripeDeps {
  readonly normalize: SageNormalizeConfig;
  readonly ledger: PostingLedger;
  readonly poster: StripeInvoicePoster;
  readonly writeBack?: SageStripeWriteBack;
}

export type SageToStripeItemOutcome =
  | {
      readonly sageInvoiceId: string;
      readonly status: 'created';
      readonly stripeInvoiceId: string;
      readonly hostedInvoiceUrl?: string;
      readonly sageWriteBack?: 'ok' | 'failed' | 'skipped';
      readonly writeBackError?: string;
    }
  | {
      readonly sageInvoiceId: string;
      readonly status: 'dry-run';
      readonly payload: unknown;
    }
  | {
      readonly sageInvoiceId: string;
      readonly status: 'already-posted';
      readonly stripeInvoiceId?: string;
    }
  | { readonly sageInvoiceId: string; readonly status: 'skipped'; readonly reason: string }
  | {
      readonly sageInvoiceId: string;
      readonly status: 'failed';
      readonly code: string;
      readonly message: string;
    };

export interface SageToStripeOutcome {
  readonly attempted: number;
  readonly created: number;
  readonly dryRunCount: number;
  readonly skipped: number;
  readonly alreadyPosted: number;
  readonly failed: number;
  readonly results: readonly SageToStripeItemOutcome[];
}

/** Stripe + ledger calls per Sage invoice; cap in-flight posts on a poll. */
const POST_CONCURRENCY = 8;
/** How long a second worker waits for the first to finish Stripe create. */
const PENDING_POLL_MS = 250;
const PENDING_POLL_ATTEMPTS = 24;

export async function runSageToStripe(
  invoices: readonly SageArInvoice[],
  deps: SageToStripeDeps,
): Promise<SageToStripeOutcome> {
  const results = await mapPool(invoices, POST_CONCURRENCY, (invoice) => processOne(invoice, deps));

  return {
    attempted: invoices.length,
    created: results.filter((r) => r.status === 'created').length,
    dryRunCount: results.filter((r) => r.status === 'dry-run').length,
    skipped: results.filter((r) => r.status === 'skipped').length,
    alreadyPosted: results.filter((r) => r.status === 'already-posted').length,
    failed: results.filter((r) => r.status === 'failed').length,
    results,
  };
}

async function mapPool<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= items.length) return;
        results[index] = await fn(items[index]!);
      }
    }),
  );
  return results;
}

async function processOne(
  invoice: SageArInvoice,
  deps: SageToStripeDeps,
): Promise<SageToStripeItemOutcome> {
  const sageInvoiceId = invoice.id === '' ? '(missing-id)' : invoice.id;

  let normalized;
  try {
    normalized = normalizeSageInvoice(invoice, deps.normalize);
  } catch (error) {
    return failure(sageInvoiceId, error);
  }

  if (normalized.kind === 'skip') {
    return { sageInvoiceId, status: 'skipped', reason: normalized.reason };
  }

  const { draft } = normalized;
  const key = postingKey('SAGE-STRIPE', draft.sageInvoiceId, 'collect');

  let claimed: string[] = [];
  try {
    const claim = await deps.ledger.claim([key], SAGE_TO_STRIPE_WINDOW);
    if (claim.alreadyPosted.length > 0) {
      const existing = await deps.ledger.get(key);
      return {
        sageInvoiceId: draft.sageInvoiceId,
        status: 'already-posted',
        ...(existing?.intacctRef !== undefined ? { stripeInvoiceId: existing.intacctRef } : {}),
      };
    }
    if (claim.claimed.length === 0 && claim.alreadyPending.length > 0) {
      const existing = await waitForPosted(deps.ledger, key);
      if (existing?.state === 'posted') {
        return {
          sageInvoiceId: draft.sageInvoiceId,
          status: 'already-posted',
          ...(existing.intacctRef !== undefined ? { stripeInvoiceId: existing.intacctRef } : {}),
        };
      }
      claimed = [...claim.alreadyPending];
    } else {
      claimed = [...claim.claimed];
    }

    const result = await deps.poster.create(draft);
    if (!result.created) {
      await deps.ledger.release(claimed);
      return { sageInvoiceId: draft.sageInvoiceId, status: 'dry-run', payload: result.payload };
    }

    let sageWriteBack: 'ok' | 'failed' | 'skipped' = 'skipped';
    let writeBackError: string | undefined;
    if (deps.writeBack !== undefined) {
      try {
        await deps.writeBack.recordStripeInvoiceId(draft.sageInvoiceId, result.stripeInvoiceId);
        sageWriteBack = 'ok';
      } catch (error) {
        sageWriteBack = 'failed';
        writeBackError = error instanceof Error ? error.message : String(error);
      }
    }

    await deps.ledger.markPosted(claimed, result.stripeInvoiceId);
    return {
      sageInvoiceId: draft.sageInvoiceId,
      status: 'created',
      stripeInvoiceId: result.stripeInvoiceId,
      sageWriteBack,
      ...(writeBackError !== undefined ? { writeBackError } : {}),
      ...(result.hostedInvoiceUrl !== undefined ? { hostedInvoiceUrl: result.hostedInvoiceUrl } : {}),
    };
  } catch (error) {
    if (claimed.length > 0) {
      try {
        await deps.ledger.release(claimed);
      } catch {
        // A posted key must not be released; surface the original error.
      }
    }
    return failure(draft.sageInvoiceId, error);
  }
}

async function waitForPosted(ledger: PostingLedger, key: string): Promise<LedgerRecord | undefined> {
  for (let attempt = 0; attempt < PENDING_POLL_ATTEMPTS; attempt += 1) {
    const existing = await ledger.get(key);
    if (existing?.state === 'posted') return existing;
    await new Promise((resolve) => setTimeout(resolve, PENDING_POLL_MS));
  }
  return ledger.get(key);
}

function failure(sageInvoiceId: string, error: unknown): SageToStripeItemOutcome {
  if (error instanceof SageNormalizeError) {
    return { sageInvoiceId, status: 'failed', code: error.code, message: error.message };
  }
  return {
    sageInvoiceId,
    status: 'failed',
    code: error instanceof Error ? error.name : 'Error',
    message: error instanceof Error ? error.message : String(error),
  };
}
