/**
 * Normalizer — Stripe invoice objects in, `ArInvoiceLineInput`s out.
 *
 * Everything the mapping spec (§2, §3) settles is hardcoded; everything still
 * open is forced to the caller as explicit configuration, so no unresolved
 * question hides behind a default:
 *
 * - **Q2 (open): is Stripe's line `amount` pre- or post-discount?** The
 *   gross/discount derivation is a swappable `AmountDerivation`. Both spec
 *   candidates are exported; the config must pick one. When the first real
 *   AutoHub invoice JSON lands, flipping the choice is a one-line change.
 * - **Q1 (answered, 30 Jul StratFin sync): the invoice date is
 *   `invoice.created`** — but converted to a display timezone that is *not yet
 *   pinned*, and a late-night invoice can fall either side of a month-end
 *   batch boundary depending on it. `invoiceDateOf` is therefore required
 *   config with no default; `dateInTimeZone` is provided for building it.
 * - **Q5 (open): the Stripe→`PR-xxx` item table is incomplete**
 *   (`docs/item-mapping.csv` has the Sage side only). The map is caller
 *   config, keyed by Stripe price ID or product ID (price wins), and an
 *   unmapped line is an error, never a passthrough.
 * - **Q6: `cus_IH9PQvVo0O2Gjq` is excluded from all posting.** On by default;
 *   override `excludedCustomerIds` only with finance's blessing.
 * - **Q7 (open): negative/credit lines have never been seen** — the December
 *   batch has none. They fail loudly here rather than guess at sign handling.
 * - **Q9 (assumed): USD only.** Any other currency is an error.
 *
 * Zero-amount lines pass through and will emit zero-amount JE lines. No
 * reference batch contains one, so whether the legacy process skips them (and
 * whether Intacct accepts them) is unobserved — revisit on first occurrence.
 *
 * `customer` passes through verbatim — AutoHub's Intacct customer master is
 * keyed on the raw `cus_*` id (spec §2). `customer_name` is carried for the
 * legacy `SERVICE_PROVIDER` column, which finance has since said to drop
 * (Q3, 30 Jul); it stays here only until the builder drops the field.
 */

import type { ArInvoiceLineInput } from '../types.js';

/** The subset of a Stripe invoice the normalizer reads. */
export interface StripeInvoice {
  readonly id: string;
  readonly customer: string;
  readonly customer_name?: string | null;
  /** Unix seconds. Q1: this is the invoice-date source field. */
  readonly created: number;
  readonly currency: string;
  /**
   * Integer cents, pre-discount. Optional: when present together with
   * `total`, enables the invoice-level consistency check below.
   */
  readonly subtotal?: number;
  /** Integer cents, post-discount. */
  readonly total?: number;
  readonly lines: { readonly data: readonly StripeInvoiceLine[] };
}

export interface StripeInvoiceLine {
  readonly id: string;
  /** Integer cents. Whether this is pre- or post-discount is exactly Q2. */
  readonly amount: number;
  readonly currency: string;
  readonly discount_amounts?: readonly { readonly amount: number }[];
  readonly price?: { readonly id: string; readonly product: string } | null;
}

/**
 * Q2 decision point: derive (gross, discount) from a line's `amount` and the
 * sum of its `discount_amounts`. Exactly one of the two candidates below is
 * right, and one real discounted invoice settles which (spec §3).
 */
export type AmountDerivation = (
  amountCents: number,
  discountCents: number,
) => { grossCents: number; discountCents: number };

/** Spec §3 option A: `amount` is post-discount (net), so gross = amount + discounts. */
export const amountIsNet: AmountDerivation = (amountCents, discountCents) => ({
  grossCents: amountCents + discountCents,
  discountCents,
});

/** Spec §3 option B: `amount` is pre-discount (gross), so gross = amount. */
export const amountIsGross: AmountDerivation = (amountCents, discountCents) => ({
  grossCents: amountCents,
  discountCents,
});

/** Q6 — excluded from all posting per the walkthrough; identity unknown. */
export const EXCLUDED_CUSTOMER_ID = 'cus_IH9PQvVo0O2Gjq';

export interface NormalizeConfig {
  /** Stripe price ID or product ID → Sage item code (`PR-xxx`). Price wins. */
  readonly itemMap: ReadonlyMap<string, string>;
  /** Q2: which derivation applies. Pass `amountIsNet` or `amountIsGross`. */
  readonly amountDerivation: AmountDerivation;
  /**
   * Unix seconds → ISO `YYYY-MM-DD` invoice date. Required, no default: the
   * timezone is unpinned and silently assuming UTC could shift a late-night
   * invoice across a batch (even month-end) boundary. Typically
   * `(s) => dateInTimeZone(s, tz)` once tz is confirmed.
   */
  readonly invoiceDateOf: (createdEpochSeconds: number) => string;
  readonly excludedCustomerIds?: ReadonlySet<string>;
}

export type NormalizeErrorCode =
  | 'NORM_UNSUPPORTED_CURRENCY'
  | 'NORM_UNMAPPED_ITEM'
  | 'NORM_NEGATIVE_AMOUNT'
  | 'NORM_INVALID_AMOUNT'
  | 'NORM_MISSING_FIELD'
  | 'NORM_INVALID_DATE'
  | 'NORM_INCONSISTENT_INVOICE';

export class NormalizeError extends Error {
  override readonly name = 'NormalizeError';
  constructor(
    readonly code: NormalizeErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Normalize one Stripe invoice into builder inputs, one per invoice line.
 * An excluded customer yields `[]`. Whether same-(customer, item, date) lines
 * must additionally be aggregated is unobserved in the reference data; until
 * a counterexample appears, lines pass through 1:1.
 */
export function normalizeStripeInvoice(
  invoice: StripeInvoice,
  config: NormalizeConfig,
): ArInvoiceLineInput[] {
  const excluded = config.excludedCustomerIds ?? new Set([EXCLUDED_CUSTOMER_ID]);

  if (!invoice.customer) {
    throw new NormalizeError('NORM_MISSING_FIELD', `${invoice.id}: invoice has no customer`);
  }
  if (excluded.has(invoice.customer)) return [];
  requireUsd(invoice.currency, invoice.id);

  const invoiceDate = config.invoiceDateOf(invoice.created);
  if (!ISO_DATE.test(invoiceDate)) {
    throw new NormalizeError(
      'NORM_INVALID_DATE',
      `${invoice.id}: invoiceDateOf(${String(invoice.created)}) returned ${JSON.stringify(invoiceDate)}, not YYYY-MM-DD`,
    );
  }

  // Invoice-level consistency check — finance's own `d` column from the Dec
  // 2025 workings workbook (`d = Subtotal − Discount − Total`, expected 0).
  // One real December invoice violates it by $700; deriving gross from such
  // an invoice silently books the wrong deferred revenue, so mismatches are
  // routed to review here rather than guessed at. Runs only when the invoice
  // carries both totals; tax-bearing invoices would need this revisited
  // (AutoHub's December export has no tax anywhere).
  if (invoice.subtotal !== undefined && invoice.total !== undefined) {
    const lineDiscounts = invoice.lines.data.reduce(
      (sum, line) => sum + (line.discount_amounts ?? []).reduce((s, d) => s + d.amount, 0),
      0,
    );
    if (invoice.subtotal - lineDiscounts !== invoice.total) {
      throw new NormalizeError(
        'NORM_INCONSISTENT_INVOICE',
        `${invoice.id}: subtotal ${String(invoice.subtotal)} − discounts ${String(lineDiscounts)} ≠ total ${String(invoice.total)}`,
      );
    }
  }

  return invoice.lines.data.map((line) => {
    const where = `${invoice.id}/${line.id}`;
    requireUsd(line.currency, where);

    // Validate each discount entry, not just the sum — a negative entry offset
    // by a positive one must not slip past the Q7 guard below.
    const discountAmounts = (line.discount_amounts ?? []).map((d) => d.amount);
    const discountTotal = discountAmounts.reduce((sum, d) => sum + d, 0);
    for (const cents of [line.amount, ...discountAmounts]) {
      if (!Number.isInteger(cents)) {
        throw new NormalizeError('NORM_INVALID_AMOUNT', `${where}: non-integer cents (${String(cents)})`);
      }
      // Q7: credits/refunds/negative lines are unresolved — refuse to guess.
      if (cents < 0) {
        throw new NormalizeError('NORM_NEGATIVE_AMOUNT', `${where}: negative amount (${String(cents)}), Q7 unresolved`);
      }
    }

    const itemCode =
      (line.price?.id !== undefined ? config.itemMap.get(line.price.id) : undefined) ??
      (line.price?.product !== undefined ? config.itemMap.get(line.price.product) : undefined);
    if (itemCode === undefined) {
      throw new NormalizeError(
        'NORM_UNMAPPED_ITEM',
        `${where}: no item mapping for price ${line.price?.id ?? '(none)'} / product ${line.price?.product ?? '(none)'}`,
      );
    }

    const { grossCents, discountCents } = config.amountDerivation(line.amount, discountTotal);
    return {
      stripeInvoiceId: invoice.id,
      stripeLineId: line.id,
      customerId: invoice.customer,
      customerName: invoice.customer_name ?? '',
      itemCode,
      invoiceDate,
      grossCents,
      discountCents,
    };
  });
}

/**
 * Unix seconds → the calendar date in an IANA timezone, ISO `YYYY-MM-DD`.
 * The building block for `invoiceDateOf` once the display timezone is pinned.
 */
export function dateInTimeZone(epochSeconds: number, timeZone: string): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(epochSeconds * 1000));
}

function requireUsd(currency: string, where: string): void {
  if (currency.toLowerCase() !== 'usd') {
    throw new NormalizeError('NORM_UNSUPPORTED_CURRENCY', `${where}: currency ${currency}, Q9 assumes USD-only`);
  }
}
