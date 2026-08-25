/**
 * Stripe invoice → Intacct AR sub-ledger invoice.
 *
 *   normalize → claim → build → create → markPosted | release
 *
 * The sub-ledger alternative to `runArBatch`. Same ports, same dry-run
 * contract, same idempotency discipline — only the destination object differs
 * (an AR invoice document rather than a GL journal entry).
 *
 * **Per invoice, not per batch.** One Stripe invoice becomes one Sage invoice,
 * so unlike `runArBatch` there is no window to assemble and no batch to reject
 * as a whole. A window guard would be meaningless here: the AR invoice carries
 * its own invoice date, and Intacct dates the GL from that.
 *
 * **Identity is `SAGE-ARINV#{in_…}#invoice`** — one key per Stripe invoice, not
 * per line, because the whole invoice replicates as a single document. The
 * `intacctRef` stored on `markPosted` is the **Sage invoice record key**, which
 * is what cash apply later pays against. That makes the ledger the join between
 * the two systems: no separate mapping table, and a replay cannot create a
 * second invoice.
 *
 * **An excluded customer or a filtered status yields `skipped`**, exactly as the
 * journal path yields no lines — the same `NormalizeConfig` drives both, so the
 * two modes can never disagree about which invoices belong in Sage.
 *
 * Dry-run releases the claim and leaves the ledger untouched, matching
 * `runArBatch` and `runSageToStripe`.
 */

import { postingKey, type PostingLedger } from '../idempotency/posting-ledger.js';
import {
  buildArSubledgerInvoice,
  type ArSubledgerInvoiceDraft,
} from '../je-builder/ar-subledger.js';
import {
  normalizeStripeInvoice,
  type NormalizeConfig,
  type StripeInvoice,
} from '../normalize/stripe-invoice.js';
import type { TenantProfile } from '../types.js';

/** Synthetic ledger window — this flow is not weekly-batched. */
export const AR_SUBLEDGER_WINDOW = 'ar-subledger';

/** Default terms when Stripe carries no `due_date`. */
export const DEFAULT_DUE_DAYS = 30;

export function arSubledgerKey(stripeInvoiceId: string): string {
  return postingKey('SAGE-ARINV', stripeInvoiceId, 'invoice');
}

export type ArSubledgerCreateResult =
  | { readonly created: true; readonly sageInvoiceKey: string }
  | { readonly created: false; readonly payload: unknown };

/** What the orchestrator needs from an Intacct client (or a stand-in). */
export interface ArSubledgerPoster {
  create(draft: ArSubledgerInvoiceDraft): Promise<ArSubledgerCreateResult>;
}

export interface ArSubledgerDeps {
  readonly normalize: NormalizeConfig;
  readonly tenant: TenantProfile;
  readonly ledger: PostingLedger;
  readonly poster: ArSubledgerPoster;
  /** Terms in days when the Stripe invoice has no `due_date`. */
  readonly dueDays?: number;
  /** Explicit revenue/deferred account, or undefined to let Intacct derive it. */
  readonly revenueAccount?: string | undefined;
  /**
   * Discount GL. Set → discounts post as their own lines against it; unset →
   * they stay netted into the revenue line. See `buildArSubledgerInvoice`.
   */
  readonly discountAccount?: string | undefined;
  /** Pass Stripe's invoice number through to Sage, keeping one sequence. */
  readonly useStripeInvoiceNumber?: boolean;
}

export interface ArSubledgerOutcome {
  readonly stripeInvoiceId: string;
  readonly posted: boolean;
  readonly reason:
    | 'posted'
    | 'dry-run'
    | 'already-posted'
    | 'already-pending'
    | 'skipped';
  /** Sage invoice record key, once known. Cash apply pays against this. */
  readonly sageInvoiceKey?: string;
  readonly lineCount?: number;
  readonly totalCents?: number;
}

export async function runArSubledgerInvoice(
  invoice: StripeInvoice,
  deps: ArSubledgerDeps,
): Promise<ArSubledgerOutcome> {
  const base = { stripeInvoiceId: invoice.id, posted: false as const };

  // Shared with the journal path: exclusions, status rule, item map, UTC dates.
  const inputs = normalizeStripeInvoice(invoice, deps.normalize);
  if (inputs.length === 0) {
    return { ...base, reason: 'skipped' };
  }

  const key = arSubledgerKey(invoice.id);
  const claim = await deps.ledger.claim([key], AR_SUBLEDGER_WINDOW);
  if (claim.alreadyPosted.length > 0) {
    const existing = await deps.ledger.get(key);
    return {
      ...base,
      reason: 'already-posted',
      ...(existing?.intacctRef !== undefined ? { sageInvoiceKey: existing.intacctRef } : {}),
    };
  }
  if (claim.claimed.length === 0) {
    return { ...base, reason: 'already-pending' };
  }

  // Build and post inside one try. The build throws on data it refuses to post
  // — a line discounted below zero — and it runs *after* the claim, so leaving
  // it outside held the claim for ever. A held claim is worse than a failure:
  // the invoice reads as `already-pending`, so nothing retries it. Seven of
  // AutoHub's June/July invoices take this path.
  let draft: ArSubledgerInvoiceDraft;
  let totalCents: number;
  let result: ArSubledgerCreateResult;
  try {
    draft = buildArSubledgerInvoice(inputs, {
      tenant: deps.tenant,
      dueDate: dueDateOf(invoice, inputs[0]!.invoiceDate, deps),
      description: `Stripe invoice ${invoice.id}`,
      ...(deps.useStripeInvoiceNumber === true && present(invoice.number)
        ? { invoiceNumber: invoice.number }
        : {}),
      ...(deps.revenueAccount !== undefined ? { revenueAccount: deps.revenueAccount } : {}),
      ...(deps.discountAccount !== undefined ? { discountAccount: deps.discountAccount } : {}),
    });
    totalCents = draft.lines.reduce((sum, line) => sum + line.amountCents, 0);
    result = await deps.poster.create(draft);
  } catch (error) {
    await deps.ledger.release(claim.claimed);
    throw error;
  }

  if (!result.created) {
    await deps.ledger.release(claim.claimed);
    return { ...base, reason: 'dry-run', lineCount: draft.lines.length, totalCents };
  }

  await deps.ledger.markPosted(claim.claimed, result.sageInvoiceKey);
  return {
    stripeInvoiceId: invoice.id,
    posted: true,
    reason: 'posted',
    sageInvoiceKey: result.sageInvoiceKey,
    lineCount: draft.lines.length,
    totalCents,
  };
}

/**
 * The Sage key for an already-replicated Stripe invoice, or undefined.
 *
 * Cash apply needs it on `invoice.paid`, and the ledger is the only place it
 * lives — deliberately, so there is one record of the Stripe↔Sage join and it
 * is the same record that prevents a duplicate invoice.
 */
export async function replicatedSageInvoiceKey(
  ledger: PostingLedger,
  stripeInvoiceId: string,
): Promise<string | undefined> {
  const record = await ledger.get(arSubledgerKey(stripeInvoiceId));
  return record?.state === 'posted' ? record.intacctRef : undefined;
}

function dueDateOf(
  invoice: StripeInvoice,
  invoiceDate: string,
  deps: ArSubledgerDeps,
): string {
  if (typeof invoice.due_date === 'number' && Number.isFinite(invoice.due_date)) {
    const fromStripe = deps.normalize.invoiceDateOf(invoice.due_date);
    if (fromStripe >= invoiceDate) return fromStripe;
  }
  return addDays(invoiceDate, deps.dueDays ?? DEFAULT_DUE_DAYS);
}

/** ISO date + n days, in UTC. Intacct rejects a due date before the invoice date. */
function addDays(isoDate: string, days: number): string {
  const at = Date.parse(`${isoDate}T00:00:00.000Z`);
  if (!Number.isFinite(at)) return isoDate;
  return new Date(at + days * 86_400_000).toISOString().slice(0, 10);
}

function present(value: string | undefined): value is string {
  return value !== undefined && value.trim() !== '';
}
