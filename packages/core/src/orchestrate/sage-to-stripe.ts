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
 * (`in_…`), not an Intacct JE key. Stripe's own Idempotency-Key on create
 * makes a crash-between-create-and-markPosted retry safe: `alreadyPending`
 * invoices are sent again rather than skipped.
 *
 * Dry-run flows through the poster: `{ created: false }` releases the claim
 * so the ledger is untouched, matching `runArBatch`.
 */

import { postingKey, type PostingLedger } from '../idempotency/posting-ledger.js';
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

export interface SageToStripeDeps {
  readonly normalize: SageNormalizeConfig;
  readonly ledger: PostingLedger;
  readonly poster: StripeInvoicePoster;
}

export type SageToStripeItemOutcome =
  | {
      readonly sageInvoiceId: string;
      readonly status: 'created';
      readonly stripeInvoiceId: string;
      readonly hostedInvoiceUrl?: string;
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
    claimed = [...claim.claimed, ...claim.alreadyPending];

    const result = await deps.poster.create(draft);
    if (!result.created) {
      await deps.ledger.release(claim.claimed);
      return { sageInvoiceId: draft.sageInvoiceId, status: 'dry-run', payload: result.payload };
    }

    await deps.ledger.markPosted(claimed, result.stripeInvoiceId);
    return {
      sageInvoiceId: draft.sageInvoiceId,
      status: 'created',
      stripeInvoiceId: result.stripeInvoiceId,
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
