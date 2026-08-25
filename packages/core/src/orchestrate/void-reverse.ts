/**
 * A Stripe void, carried through to Sage as a reversal.
 *
 * Until now `invoice.voided` was recorded and flagged, never acted on, because
 * nobody had said what a void should become. Mohit answered it on 25 Aug 2026:
 * reverse the AR invoice, explicitly **not** a credit note, *"consistent with
 * our current practice of voiding invoices rather than issuing credit notes."*
 *
 * The sequence, and why it is this way round:
 *
 *   1. If cash was applied, reverse the **payment** first. Sage refuses to
 *      reverse an invoice that still has cash against it.
 *   2. Reverse the **invoice**.
 *
 * Both RECORDNOs are already in the posting ledger, written when we created
 * them, so nothing has to be looked up in Sage to find them.
 *
 * **Idempotency.** Each reversal claims its own ledger key, so a redelivered
 * void — Stripe retries for up to three days — cannot reverse twice. That
 * matters more here than on the create path: a double reversal is a second
 * offsetting document, and it balances, so nothing downstream would notice.
 *
 * **What is deliberately not here.** `invoice.marked_uncollectible` is not a
 * void. Mohit asked us to define its treatment rather than specifying one, and
 * a write-off needs a bad-debt account that is still unnamed — so it stays
 * flagged. Uncollectible is also not terminal in Stripe: it can still become
 * paid, and reversing on the event would mean un-reversing on recovery.
 */

import { postingKey, type ClaimOutcome, type PostingLedger } from '../idempotency/posting-ledger.js';

/** Window for reversal ledger keys — reversals are not batched by week. */
export const VOID_REVERSE_WINDOW = 'void-reverse';

export interface ReversalTarget {
  readonly recordNo: string;
  readonly dateReversed: string;
  readonly description: string;
}

export interface ReversalPoster {
  reverse(
    what: 'invoice' | 'payment',
    input: ReversalTarget,
  ): Promise<{ posted: boolean; intacctRef?: string | undefined }>;
}

export interface VoidReverseDeps {
  readonly ledger: PostingLedger;
  readonly poster: ReversalPoster;
  /** RECORDNO of the replicated AR invoice, or undefined if it never reached Sage. */
  readonly sageInvoiceKey?: string | undefined;
  /** RECORDNO of the applied payment, or undefined if it was never paid. */
  readonly sagePaymentKey?: string | undefined;
  /**
   * ISO `YYYY-MM-DD`. **When the void happened, not the invoice date.** A June
   * invoice voided in August belongs in August; back-dating it would rewrite a
   * period finance has closed. Choosing the date is only possible because
   * "Enable edit of reversal dates" is on — that is what answered V3.
   */
  readonly dateReversed: string;
}

export type VoidReverseOutcome =
  | { readonly reversed: false; readonly reason: 'not-replicated' }
  | { readonly reversed: false; readonly reason: 'already-reversed' }
  | { readonly reversed: false; readonly reason: 'dry-run' }
  | {
      readonly reversed: true;
      readonly invoiceReversalRef?: string | undefined;
      readonly paymentReversalRef?: string | undefined;
    };

export const voidInvoiceKey = (stripeInvoiceId: string): string =>
  postingKey('SAGE-REVERSE', stripeInvoiceId, 'invoice');

export const voidPaymentKey = (stripeInvoiceId: string): string =>
  postingKey('SAGE-REVERSE', stripeInvoiceId, 'payment');

export async function runVoidReverse(
  stripeInvoiceId: string,
  deps: VoidReverseDeps,
): Promise<VoidReverseOutcome> {
  // Never replicated — a void before the invoice reached Sage is a non-event,
  // which is exactly what the old journal path relied on.
  if (deps.sageInvoiceKey === undefined || deps.sageInvoiceKey === '') {
    return { reversed: false, reason: 'not-replicated' };
  }

  const invoiceKey = voidInvoiceKey(stripeInvoiceId);
  const claim: ClaimOutcome = await deps.ledger.claim([invoiceKey], VOID_REVERSE_WINDOW);
  if (claim.alreadyPosted.length > 0) return { reversed: false, reason: 'already-reversed' };
  if (claim.claimed.length === 0) return { reversed: false, reason: 'already-reversed' };

  let paymentReversalRef: string | undefined;
  let dryRun = false;

  try {
    // Payment first. Sage will not reverse an invoice with cash still on it,
    // and doing these out of order fails after the first one has landed.
    if (deps.sagePaymentKey !== undefined && deps.sagePaymentKey !== '') {
      const paymentKey = voidPaymentKey(stripeInvoiceId);
      const payClaim = await deps.ledger.claim([paymentKey], VOID_REVERSE_WINDOW);
      if (payClaim.claimed.length > 0) {
        const result = await deps.poster.reverse('payment', {
          recordNo: deps.sagePaymentKey,
          dateReversed: deps.dateReversed,
          description: `Reversal of payment for voided Stripe invoice ${stripeInvoiceId}`,
        });
        if (result.posted) {
          paymentReversalRef = result.intacctRef;
          await deps.ledger.markPosted(payClaim.claimed, result.intacctRef ?? deps.sagePaymentKey);
        } else {
          dryRun = true;
          await deps.ledger.release(payClaim.claimed);
        }
      }
    }

    const result = await deps.poster.reverse('invoice', {
      recordNo: deps.sageInvoiceKey,
      dateReversed: deps.dateReversed,
      description: `Reversal of voided Stripe invoice ${stripeInvoiceId}`,
    });
    if (!result.posted) {
      await deps.ledger.release(claim.claimed);
      return { reversed: false, reason: 'dry-run' };
    }

    await deps.ledger.markPosted(claim.claimed, result.intacctRef ?? deps.sageInvoiceKey);
    return {
      reversed: true,
      invoiceReversalRef: result.intacctRef,
      ...(paymentReversalRef !== undefined ? { paymentReversalRef } : {}),
    };
  } catch (error) {
    // Release the invoice claim so a retry can try again. The payment claim is
    // deliberately *not* released if its reversal succeeded — that one really
    // did happen, and re-reversing it would be a second offsetting document.
    await deps.ledger.release(claim.claimed);
    throw error;
  } finally {
    if (dryRun) await deps.ledger.release(claim.claimed);
  }
}
