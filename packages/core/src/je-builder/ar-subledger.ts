/**
 * AR sub-ledger invoice — the *other* way to record a Stripe invoice in Sage.
 *
 * `ar-invoice.ts` (next to this file) builds the **journal entry**: three lines
 * per invoice line, `Dr 11001 net / Dr 23000 discount / Cr 23000 gross`. That
 * reproduces ERO's upload file exactly, and it is what ships today.
 *
 * This builds the **AR invoice document** instead. Mohit Anand asked for it on
 * the 19 Aug 2026 StratFin sync: a journal lands in the ledger but never in the
 * AR sub-ledger, so Intacct cannot produce an **AR aging** from it. Creating the
 * invoice gives him the aging, and Intacct posts the GL itself from its AR
 * configuration.
 *
 * **The two are alternatives, never both.** Posting the journal *and* creating
 * the invoice books the receivable twice. Selection is `ArPostingMode` on the
 * worker; this module has no opinion beyond refusing to build nothing.
 *
 * **What changes in the ledger, and what does not.** The net GL effect is the
 * same either way:
 *
 *     journal:  Dr 11001 net + Dr 23000 discount + Cr 23000 gross
 *               → 11001 +net, 23000 −net          (since net = gross − discount)
 *     invoice:  Dr AR net / Cr revenue net
 *               → AR +net,  revenue −net
 *
 * So switching modes does not move the net position. What is lost is the
 * gross-and-discount presentation on the ledger; what is gained is the
 * sub-ledger record and the aging. Worth saying out loud to finance, because
 * "we are changing how AR posts" otherwise sounds like the numbers move.
 *
 * **Discount presentation is a choice, driven by `discountAccount`.**
 *
 *     unset  → one line per Stripe line, at net. The original behaviour.
 *     set    → two lines: revenue at gross, and a negative discount line
 *              against the named account.
 *
 *              Dr AR           net
 *              Dr discount     discount
 *                Cr revenue    gross
 *
 * Mohit asked for the second on 25 Aug 2026: *"Discounts should be mapped as
 * separate line items on the invoice and posted to the appropriate discount GL
 * rather than being netted into the revenue line."* It restores the
 * gross-and-discount presentation the old journal had, which matters here —
 * discounts are **26% of AutoHub's gross**, $1.25M across June and July, so
 * netting them hides a quarter of the revenue story.
 *
 * The behaviour is gated on the account rather than a separate flag, because
 * the account is the thing nobody has named yet. No account, no split — there
 * is no way to configure half of this and get a balanced-but-wrong entry.
 *
 * **The net position is identical either way.** Splitting changes presentation
 * and the P&L detail, never what the customer owes.
 */

import { JeBuildError, type ArInvoiceLineInput, type TenantProfile } from '../types.js';

/** Which half of a split line this is. `revenue` when nothing is split. */
export type ArSubledgerLineKind = 'revenue' | 'discount';

export interface ArSubledgerLine {
  readonly stripeLineId: string;
  /** Sage item (`PR-xxx`). Empty when the tenant posts amount-only lines. */
  readonly itemCode: string;
  /**
   * Integer cents. Positive on a revenue line. **Negative on a discount line**,
   * which is what makes Intacct debit the discount account instead of
   * crediting revenue.
   */
  readonly amountCents: number;
  /** Line memo — the UTC invoice date, matching the journal's `MEMO`. */
  readonly description: string;
  readonly kind: ArSubledgerLineKind;
  /**
   * Account for this line. Set on discount lines only; revenue lines leave it
   * to the draft-level `revenueAccount`, or to the item's own posting setup.
   */
  readonly glAccount?: string | undefined;
}

export interface ArSubledgerInvoiceDraft {
  readonly stripeInvoiceId: string;
  readonly customerId: string;
  readonly customerName: string;
  /** ISO `YYYY-MM-DD`. */
  readonly invoiceDate: string;
  /** ISO `YYYY-MM-DD`. Intacct requires one on an AR invoice. */
  readonly dueDate: string;
  readonly locationId: string;
  /** Stripe's `in_…`, for traceability back from Sage. */
  readonly referenceNumber: string;
  readonly description: string;
  /**
   * Document number. Undefined → Intacct assigns from its own sequence.
   * Set → one sequence across both systems ("we can keep the same sequence").
   */
  readonly invoiceNumber?: string | undefined;
  /**
   * Revenue/deferred account for every line. Undefined → Intacct derives it
   * from the item's posting setup. This is finance's open question, not a
   * default worth guessing.
   */
  readonly revenueAccount?: string | undefined;
  readonly lines: readonly ArSubledgerLine[];
}

export interface ArSubledgerContext {
  readonly tenant: TenantProfile;
  /** ISO `YYYY-MM-DD`. Resolved by the caller from Stripe or a config default. */
  readonly dueDate: string;
  /** Entry description, e.g. `Stripe invoice in_1Sk…`. */
  readonly description: string;
  readonly invoiceNumber?: string | undefined;
  readonly revenueAccount?: string | undefined;
  /**
   * Discount GL. Set → discounts become their own negative lines against this
   * account. Unset → they stay netted into the revenue line.
   */
  readonly discountAccount?: string | undefined;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Normalized Stripe invoice lines → one AR invoice draft.
 *
 * Takes the *same* `ArInvoiceLineInput[]` the journal builder takes, so item
 * mapping, customer exclusion, the UTC date ruling and the status rule are
 * shared with the journal path rather than reimplemented — switching modes
 * cannot silently change which invoices post or what item they carry.
 */
export function buildArSubledgerInvoice(
  inputs: readonly ArInvoiceLineInput[],
  ctx: ArSubledgerContext,
): ArSubledgerInvoiceDraft {
  const first = inputs[0];
  if (first === undefined) {
    throw new JeBuildError('JE_INVALID_AMOUNT', 'AR sub-ledger invoice has no lines');
  }
  if (!ISO_DATE.test(ctx.dueDate)) {
    throw new JeBuildError('JE_INVALID_AMOUNT', `dueDate ${JSON.stringify(ctx.dueDate)} is not ISO YYYY-MM-DD`);
  }

  const splitDiscounts = ctx.discountAccount !== undefined && ctx.discountAccount !== '';

  const lines = inputs.flatMap((input): ArSubledgerLine[] => {
    const where = `${input.stripeInvoiceId}/${input.stripeLineId}`;

    // One Stripe invoice becomes one Sage invoice. Mixed sources would produce
    // a document that reconciles to nothing, so refuse rather than merge.
    if (input.stripeInvoiceId !== first.stripeInvoiceId) {
      throw new JeBuildError(
        'JE_INVALID_AMOUNT',
        `${where}: belongs to ${input.stripeInvoiceId}, not ${first.stripeInvoiceId} — one Stripe invoice per AR invoice`,
      );
    }
    if (input.customerId !== first.customerId) {
      throw new JeBuildError(
        'JE_INVALID_AMOUNT',
        `${where}: customer ${input.customerId} differs from ${first.customerId}`,
      );
    }
    if (!Number.isInteger(input.grossCents) || !Number.isInteger(input.discountCents)) {
      throw new JeBuildError(
        'JE_INVALID_AMOUNT',
        `${where}: amounts must be integer cents (gross=${String(input.grossCents)}, discount=${String(input.discountCents)})`,
      );
    }

    // Checked on the net even when splitting: two lines that sum below zero
    // are still a credit, and a credit belongs on a credit memo either way.
    const netCents = input.grossCents - input.discountCents;
    if (netCents < 0) {
      throw new JeBuildError(
        'JE_INVALID_DISCOUNT',
        `${where}: net ${String(netCents)} is negative — a credit belongs on a credit memo, not an AR invoice`,
      );
    }

    if (!splitDiscounts) {
      return [
        {
          stripeLineId: input.stripeLineId,
          itemCode: input.itemCode,
          amountCents: netCents,
          description: input.invoiceDate,
          kind: 'revenue',
        },
      ];
    }

    const revenue: ArSubledgerLine = {
      stripeLineId: input.stripeLineId,
      itemCode: input.itemCode,
      amountCents: input.grossCents,
      description: input.invoiceDate,
      kind: 'revenue',
    };
    // A zero discount would post an empty line for no reason. Only emit the
    // second line when there is genuinely something to present.
    if (input.discountCents === 0) return [revenue];

    return [
      revenue,
      {
        stripeLineId: input.stripeLineId,
        // No item: a discount is not a sale of anything, and giving it the
        // revenue item would double the item's units on every discounted line.
        itemCode: '',
        amountCents: -input.discountCents,
        description: input.invoiceDate,
        kind: 'discount',
        glAccount: ctx.discountAccount,
      },
    ];
  });

  if (ctx.dueDate < first.invoiceDate) {
    throw new JeBuildError(
      'JE_INVALID_AMOUNT',
      `dueDate ${ctx.dueDate} is before invoice date ${first.invoiceDate}`,
    );
  }

  return {
    stripeInvoiceId: first.stripeInvoiceId,
    customerId: first.customerId,
    customerName: first.customerName,
    invoiceDate: first.invoiceDate,
    dueDate: ctx.dueDate,
    locationId: ctx.tenant.locationId,
    referenceNumber: first.stripeInvoiceId,
    description: ctx.description,
    ...(ctx.invoiceNumber !== undefined && ctx.invoiceNumber !== ''
      ? { invoiceNumber: ctx.invoiceNumber }
      : {}),
    ...(ctx.revenueAccount !== undefined && ctx.revenueAccount !== ''
      ? { revenueAccount: ctx.revenueAccount }
      : {}),
    lines,
  };
}

/**
 * Invoice total in cents — what Stripe billed, and what Sage should show.
 *
 * Sums every line, so a split draft nets its negative discount lines back to
 * the same figure an unsplit one produces. That equality is the point, and a
 * test pins it.
 */
export function arSubledgerTotalCents(draft: ArSubledgerInvoiceDraft): number {
  return draft.lines.reduce((sum, line) => sum + line.amountCents, 0);
}

/** Gross and discount separately — what finance's journal presented. */
export function arSubledgerGrossAndDiscountCents(draft: ArSubledgerInvoiceDraft): {
  readonly grossCents: number;
  readonly discountCents: number;
} {
  let grossCents = 0;
  let discountCents = 0;
  for (const line of draft.lines) {
    if (line.kind === 'discount') discountCents -= line.amountCents;
    else grossCents += line.amountCents;
  }
  return { grossCents, discountCents };
}
