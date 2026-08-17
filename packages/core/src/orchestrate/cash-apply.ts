/**
 * Leg B cash apply — Stripe `invoice.paid` marks the Sage AR invoice paid.
 *
 * Only invoices this connector created (metadata `sage_invoice_id`) take this
 * path. AutoHub Stripe-origin invoices stay on GL-AR timing and never hit
 * Intacct AR payment. Intacct posts the cash GL (A1); we do not write a second
 * GL-AR journal.
 *
 * Identity: `SAGE-CASH#{stripe_invoice_id}#apply`
 */

import { postingKey, type PostingLedger } from '../idempotency/posting-ledger.js';

export const SAGE_CASH_WINDOW = 'sage-cash';

export function cashApplyKey(stripeInvoiceId: string): string {
  return postingKey('SAGE-CASH', stripeInvoiceId, 'apply');
}

/** Intacct rejects a receipt date before the AR invoice date (AR-0033). */
export function laterIsoDate(a: string, b: string): string {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  const left = a.trim();
  const right = b.trim();
  if (!iso.test(right)) return left;
  if (!iso.test(left)) return right;
  return left >= right ? left : right;
}

export interface CashApplyRequest {
  readonly stripeInvoiceId: string;
  readonly sageInvoiceId: string;
  readonly customerId: string;
  readonly amountCents: number;
  readonly receivedDate: string;
  readonly cashGlAccount: string;
  readonly paymentMethod: string;
}

export interface CashApplyPoster {
  apply(request: CashApplyRequest): Promise<
    | { readonly posted: true; readonly intacctRef?: string }
    | { readonly posted: false; readonly payload: unknown }
  >;
}

export interface CashApplyDeps {
  readonly ledger: PostingLedger;
  readonly poster: CashApplyPoster;
}

export interface CashApplyOutcome {
  readonly stripeInvoiceId: string;
  readonly sageInvoiceId: string;
  readonly posted: boolean;
  readonly reason:
    | 'posted'
    | 'dry-run'
    | 'already-posted'
    | 'already-pending'
    | 'no-cash-account'
    | 'no-amount';
  readonly intacctRef?: string;
}

export async function runCashApply(
  request: CashApplyRequest,
  deps: CashApplyDeps,
): Promise<CashApplyOutcome> {
  const base = {
    stripeInvoiceId: request.stripeInvoiceId,
    sageInvoiceId: request.sageInvoiceId,
    posted: false as const,
  };

  if (request.cashGlAccount.trim() === '') {
    return { ...base, reason: 'no-cash-account' };
  }
  if (!Number.isInteger(request.amountCents) || request.amountCents <= 0) {
    return { ...base, reason: 'no-amount' };
  }

  const key = cashApplyKey(request.stripeInvoiceId);
  const claim = await deps.ledger.claim([key], SAGE_CASH_WINDOW);
  if (claim.alreadyPosted.length > 0) {
    const existing = await deps.ledger.get(key);
    return {
      ...base,
      reason: 'already-posted',
      ...(existing?.intacctRef !== undefined ? { intacctRef: existing.intacctRef } : {}),
    };
  }
  if (claim.claimed.length === 0) {
    return { ...base, reason: 'already-pending' };
  }

  let result: Awaited<ReturnType<CashApplyPoster['apply']>>;
  try {
    result = await deps.poster.apply(request);
  } catch (error) {
    await deps.ledger.release(claim.claimed);
    throw error;
  }

  if (!result.posted) {
    await deps.ledger.release(claim.claimed);
    return { ...base, reason: 'dry-run' };
  }

  const ref = result.intacctRef ?? `unref:cash:${request.stripeInvoiceId}`;
  await deps.ledger.markPosted(claim.claimed, ref);
  return { ...base, posted: true, reason: 'posted', intacctRef: ref };
}
