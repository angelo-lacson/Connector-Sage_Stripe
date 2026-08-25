/**
 * `ArInvoiceCreateInput` → Intacct REST AR invoice payload.
 *
 * Target: `POST /objects/accounts-receivable/invoice`.
 *
 * **Why this exists.** Leg A posts a GL journal entry today (`payload.ts`),
 * which lands in the ledger but never in the AR sub-ledger — so Intacct cannot
 * produce an AR aging for it. Mohit Anand asked for the invoice itself on the
 * 19 Aug 2026 StratFin sync: *"this is a journal entry, not an invoice… posting
 * a GL AR will just post it to the ledger and not really give us the AR aging."*
 * Creating the invoice makes Intacct post the GL from its own AR configuration,
 * which is the same flow the PRD's July architecture note described (A1).
 *
 * **Consequence worth stating.** Once Intacct derives the GL from the invoice,
 * the account split is no longer ours to choose line by line. The Dec Week 5
 * parity gate keeps proving the *inputs* are right; it stops proving the posted
 * GL is right. Whoever owns the AR posting configuration owns that half now.
 *
 * **Field shapes verified against emsofttech-imp on 20 Aug 2026**, by POSTing
 * and reading back a real invoice. The first attempt was rejected, and the
 * corrections are worth recording because none were guessable:
 *
 * - the line memo field is `memo`. `description` is valid on the *header* and
 *   rejected on a line — the opposite of the journal entry, where the line
 *   field is `description` and `memo` is rejected.
 * - `location` is not a header field at all. It is a line dimension.
 * - `item` is not a flat line field. It lives under `dimensions`, in the same
 *   shape the journal-entry payload already uses.
 * - the receivable account is **not settable on create**. A posted invoice
 *   carries `overrideOffsetGLAccount`, which looks like the way to name it, but
 *   sending it is rejected with AR-0279 — including with `11000`, the value
 *   Intacct itself writes there. It is populated from the AR configuration, not
 *   accepted from the caller. So `11001` vs `11000` is an Intacct setting after
 *   all: Accounts Receivable → Configure Accounts Receivable → Account
 *   Receivable, or the customer's AR account label. Both accounts are category
 *   `Accounts Receivable`, so `11001` is selectable there.
 * - `txnAmount` is a string, as on the journal entry.
 *
 * Two questions are deliberately left as caller configuration rather than
 * guessed at, in the same spirit as `AMOUNT_DERIVATION` and `INVOICE_STATUS_RULE`:
 *
 * - **Which GL account the line credits.** Unset → Intacct derives it from the
 *   item's revenue posting setup. Set → we name it (e.g. `23000` deferred
 *   revenue, matching the journal we post today). Finance has not confirmed
 *   which is wanted, and the wrong answer produces a clean-looking invoice with
 *   a wrong P&L that nothing downstream would catch.
 * - **Whether Sage keeps Stripe's invoice number.** Unset → Intacct assigns from
 *   its own sequence. Set → we pass Stripe's. Mohit's *"we can keep the same
 *   sequence"* (19 Aug) points at reuse but was not pinned down.
 *
 * Credit memos are a different object and are out of scope here: voiding and
 * cancellation logic is the matrix Mohit is sending separately.
 */

import { formatCents } from '@stripe-sage/core';

import { PayloadError } from './payload.js';

export interface ArInvoiceCreateLine {
  /** Sage item (`PR-xxx`). Omitted when the tenant posts amount-only lines. */
  readonly itemCode?: string | undefined;
  /** Line dimension. Location is line-level here, unlike the journal header. */
  readonly customerId?: string | undefined;
  /**
   * Integer cents. Positive on a revenue line; **negative on a discount line**,
   * which is how Intacct is told to debit `glAccountNo` rather than credit it.
   * The invoice as a whole must still be positive — a net credit belongs on a
   * credit memo, and the core builder refuses one before it reaches here.
   */
  readonly amountCents: number;
  /** Line memo. Leg A puts the UTC invoice date here, as the journal does. */
  readonly description: string;
  /**
   * Revenue/deferred account for this line. Omit to let Intacct derive it from
   * the item's posting configuration — see the note above; this is the open
   * question with finance, not a detail.
   */
  readonly glAccountNo?: string | undefined;
  /** Line location. Omitted when the header location covers the invoice. */
  readonly locationId?: string | undefined;
}

export interface ArInvoiceCreateInput {
  /** Intacct customer id. For AutoHub this is the raw Stripe `cus_…`. */
  readonly customerId: string;
  /** ISO `YYYY-MM-DD`. */
  readonly invoiceDate: string;
  /** ISO `YYYY-MM-DD`. Intacct requires a due date on an AR invoice. */
  readonly dueDate: string;
  /** Header location — `200` for AutoHub. */
  readonly locationId?: string | undefined;
  /**
   * Document number. Omit to let Intacct assign from its own sequence; pass
   * Stripe's number to keep one sequence across both systems.
   */
  readonly invoiceNumber?: string | undefined;
  /**
   * Traceability back to Stripe — the `in_…` id. Mirrors the field Leg B
   * already writes back to, so one field means "the Stripe invoice" on both
   * sides of the flow.
   */
  readonly referenceNumber?: string | undefined;
  readonly description?: string | undefined;
  readonly lines: readonly ArInvoiceCreateLine[];
}

export interface IntacctArInvoiceLinePayload {
  readonly txnAmount: string;
  /** Verified 20 Aug 2026: the field is `memo`. `description` is rejected. */
  readonly memo: string;
  readonly glAccount?: { readonly id: string };
  /** Same shape the journal entry uses. Location and item live here, not flat. */
  readonly dimensions?: {
    readonly location?: { readonly id: string };
    readonly customer?: { readonly id: string };
    readonly item?: { readonly id: string };
  };
}

export interface IntacctArInvoicePayload {
  readonly customer: { readonly id: string };
  readonly invoiceDate: string;
  readonly dueDate: string;
  readonly location?: { readonly id: string };
  readonly invoiceNumber?: string;
  readonly referenceNumber?: string;
  readonly description?: string;
  readonly lines: readonly IntacctArInvoiceLinePayload[];
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function toArInvoicePayload(input: ArInvoiceCreateInput): IntacctArInvoicePayload {
  if (input.customerId.trim() === '') {
    throw new PayloadError('AR invoice has no customer — the dimension is fixed, so the record must exist in Intacct first');
  }
  requireIsoDate(input.invoiceDate, 'invoiceDate');
  requireIsoDate(input.dueDate, 'dueDate');
  if (input.dueDate < input.invoiceDate) {
    throw new PayloadError(
      `dueDate ${input.dueDate} is before invoiceDate ${input.invoiceDate}`,
    );
  }
  if (input.lines.length === 0) {
    throw new PayloadError('AR invoice has no lines');
  }

  return {
    customer: { id: input.customerId },
    invoiceDate: input.invoiceDate,
    dueDate: input.dueDate,
    ...(present(input.invoiceNumber) ? { invoiceNumber: input.invoiceNumber! } : {}),
    ...(present(input.referenceNumber) ? { referenceNumber: input.referenceNumber! } : {}),
    ...(present(input.description) ? { description: input.description! } : {}),
    lines: input.lines.map((line, i) => toLinePayload(line, i, input)),
  };
}

function toLinePayload(
  line: ArInvoiceCreateLine,
  index: number,
  input: ArInvoiceCreateInput,
): IntacctArInvoiceLinePayload {
  const where = `line ${String(index + 1)}`;
  if (!Number.isInteger(line.amountCents)) {
    throw new PayloadError(`${where}: amount must be integer cents (got ${String(line.amountCents)})`);
  }
  if (line.amountCents < 0) {
    throw new PayloadError(
      `${where}: negative amount ${String(line.amountCents)} — a credit belongs on a credit memo, not an AR invoice`,
    );
  }

  const locationId = present(line.locationId) ? line.locationId! : input.locationId;
  const dimensions = {
    ...(present(locationId) ? { location: { id: locationId! } } : {}),
    ...(present(line.customerId) ? { customer: { id: line.customerId! } } : {}),
    ...(present(line.itemCode) ? { item: { id: line.itemCode! } } : {}),
  };

  return {
    // Same string-amount rule the journal entry needed; REST rejects numeric JSON.
    txnAmount: formatCents(line.amountCents),
    memo: line.description,
    ...(present(line.glAccountNo) ? { glAccount: { id: line.glAccountNo! } } : {}),
    ...(Object.keys(dimensions).length > 0 ? { dimensions } : {}),
  };
}

/** One-line summary for `IntacctHttpError`, so a 400 names the invoice. */
export function arInvoiceHintOf(payload: IntacctArInvoicePayload): string {
  const total = payload.lines.reduce((sum, line) => sum + Number(line.txnAmount), 0);
  return [
    `customer=${payload.customer.id}`,
    `date=${payload.invoiceDate}`,
    `ref=${payload.referenceNumber ?? ''}`,
    `lines=${String(payload.lines.length)}`,
    `total=${total.toFixed(2)}`,
    `items=${payload.lines.map((line) => line.dimensions?.item?.id ?? '(none)').join(',')}`,
  ].join(' ');
}

function present(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== '';
}

function requireIsoDate(value: string, field: string): void {
  if (!ISO_DATE.test(value)) {
    throw new PayloadError(`${field} ${JSON.stringify(value)} is not ISO YYYY-MM-DD`);
  }
}
