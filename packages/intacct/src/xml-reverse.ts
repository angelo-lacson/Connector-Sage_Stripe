/**
 * Reversing an AR invoice and its payment, over XML Web Services.
 *
 * Mohit, 25 Aug 2026: *"If an invoice that has already synced as Open is
 * subsequently voided, the corresponding AR Invoice in Sage Intacct should be
 * reversed/closed appropriately. It should not be handled through a credit
 * note, consistent with our current practice of voiding invoices rather than
 * issuing credit notes."*
 *
 * REST v1 cannot do this — `state` moves through workflow operations, not
 * PATCH — so it goes over the same gateway the cash apply already uses.
 *
 * **A paid invoice takes two steps, in order: payment first, then invoice.**
 * Sage refuses to reverse an invoice that still has cash applied to it, and
 * both keys are already in the posting ledger:
 *
 *     SAGE-ARINV#{in_}#invoice   the invoice RECORDNO
 *     SAGE-CASH#{in_}#apply      the payment RECORDNO
 *
 * **On `datereversed`.** The date is ours to choose — *"Enable edit of reversal
 * dates"* is on — and that is what makes a closed period a non-issue. We use
 * the date the void happened, not the invoice date: a June invoice voided in
 * August belongs in August, and back-dating it would rewrite a period finance
 * has already closed. That was Q8/V3, open since early August.
 *
 * **Discounts come along for free.** Reversing the invoice reverses every line
 * on it, so once discounts post as their own lines (see the core builder) rule
 * 7 — *"any reversal should also reverse the associated discount amounts"* —
 * needs no separate handling. Worth knowing rather than re-solving.
 */

import { escapeXml, toIntacctXmlDate } from './xml-ar-payment.js';

export interface ReverseInput {
  /** Intacct RECORDNO of the invoice or payment being reversed. */
  readonly recordNo: string;
  /** ISO `YYYY-MM-DD`. The date the reversal lands, not the original date. */
  readonly dateReversed: string;
  readonly description: string;
}

/** `<datereversed>` wants the parts separately, unlike ARPYMT's `mm/dd/yyyy`. */
function dateParts(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (m === null) {
    // Fall back rather than throw: a malformed date is Sage's to reject, with
    // a message naming the field, which beats a stack trace from here.
    return `<datereversed>${escapeXml(toIntacctXmlDate(iso))}</datereversed>`;
  }
  return [
    '<datereversed>',
    `<year>${m[1]}</year>`,
    `<month>${m[2]}</month>`,
    `<day>${m[3]}</day>`,
    '</datereversed>',
  ].join('');
}

export function toXmlReverseInvoiceFunction(input: ReverseInput, controlId: string): string {
  return [
    `<function controlid="${escapeXml(controlId)}">`,
    `<reverse_invoice key="${escapeXml(input.recordNo)}">`,
    dateParts(input.dateReversed),
    `<description>${escapeXml(input.description)}</description>`,
    '</reverse_invoice>',
    '</function>',
  ].join('');
}

export function toXmlReverseArPaymentFunction(input: ReverseInput, controlId: string): string {
  return [
    `<function controlid="${escapeXml(controlId)}">`,
    `<reverse_arpayment key="${escapeXml(input.recordNo)}">`,
    dateParts(input.dateReversed),
    `<description>${escapeXml(input.description)}</description>`,
    '</reverse_arpayment>',
    '</function>',
  ].join('');
}
