/**
 * Adapter: an `IntacctClient` seen as core's `JournalPoster`.
 *
 * The two interfaces were structurally compatible but differently named —
 * `post` versus `postJournalEntry` — which left the orchestrator unable to
 * accept a real client without a hand-written wrapper at every call site. This
 * is that wrapper, written once.
 *
 * The dry-run contract survives the adaptation, and that matters: a client with
 * `dryRun: true` returns `posted: false`, which `runArBatch` treats as "release
 * the claims and leave the ledger untouched". So the whole pipeline can be run
 * against real data, producing real payloads, with no durable side effect.
 */

import type {
  ArSubledgerCreateResult,
  ArSubledgerInvoiceDraft,
  ArSubledgerPoster,
  JournalLine,
  JournalPoster,
  PostResult,
} from '@stripe-sage/core';

import type { IntacctClient } from './client.js';

export function asJournalPoster(client: IntacctClient): JournalPoster {
  return {
    async post(lines: readonly JournalLine[]): Promise<PostResult> {
      const result = await client.postJournalEntry(lines);
      return result.posted
        ? { posted: true, intacctRef: result.intacctRef }
        : { posted: false };
    },
  };
}

/**
 * The same adaptation for the AR sub-ledger path: core's draft in, an Intacct
 * AR invoice out. Core stays free of Intacct field names, and the one place
 * that knows how a draft becomes a REST payload is this function plus
 * `ar-invoice-create.ts`.
 *
 * A created invoice with no key in the response is a failure, not a success:
 * cash apply pays against that key, so a missing one would leave an invoice in
 * Sage that nothing can ever settle.
 */
export function asArSubledgerPoster(client: IntacctClient): ArSubledgerPoster {
  return {
    async create(draft: ArSubledgerInvoiceDraft): Promise<ArSubledgerCreateResult> {
      const result = await client.createArInvoice({
        customerId: draft.customerId,
        invoiceDate: draft.invoiceDate,
        dueDate: draft.dueDate,
        locationId: draft.locationId,
        invoiceNumber: draft.invoiceNumber,
        referenceNumber: draft.referenceNumber,
        description: draft.description,
        lines: draft.lines.map((line) => ({
          itemCode: line.itemCode === '' ? undefined : line.itemCode,
          customerId: draft.customerId,
          amountCents: line.amountCents,
          description: line.description,
          // A discount line names its own account; a revenue line falls back
          // to the draft's, or to whatever the item's posting setup derives.
          glAccountNo: line.glAccount ?? draft.revenueAccount,
        })),
      });

      if (!result.posted) return { created: false, payload: result.payload };
      if (result.intacctRef === undefined || result.intacctRef === '') {
        throw new Error(
          `Intacct created AR invoice for ${draft.stripeInvoiceId} but returned no record key — cash apply would have nothing to pay against`,
        );
      }
      return { created: true, sageInvoiceKey: result.intacctRef };
    },
  };
}
