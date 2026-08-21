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
 * - **Q1 (fully answered): the invoice date is `invoice.created`, read in
 *   `UTC`.** The field came from the 30 Jul StratFin sync; the timezone was
 *   ruled UTC on 3 Aug 2026, matching the Dec-2025 workings workbook, which
 *   derives every month key from its UTC date column. Use
 *   `invoiceDateOfUtc` — the one blessed implementation. `invoiceDateOf`
 *   stays required config rather than defaulting, because the choice moves
 *   late-evening invoices across month-end batch boundaries and TotalUptime
 *   may be ruled differently; it should be a visible decision at every
 *   call site, not an inherited default.
 * - **Q5 (open): the Stripe→`PR-xxx` item table is incomplete**
 *   (`docs/item-mapping.csv` has the Sage side only). The map is caller
 *   config, keyed by Stripe price ID or product ID (price wins), and an
 *   unmapped line is an error, never a passthrough.
 * - **Q6: `cus_IH9PQvVo0O2Gjq` is excluded from all posting.** On by default;
 *   override `excludedCustomerIds` only with finance's blessing.
 * - **Q7 (answered for posting): refunds / credits appear as a negative
 *   amount on the same customer.** Line `amount` may be negative; the JE
 *   builder swaps debit/credit so Intacct never sees a negative txnAmount.
 *   Negative *discount* entries are still refused — those are not credits.
 * - **Q9 (assumed): USD only.** Any other currency is an error.
 * - **Q13 (open): which invoice statuses post?** The Dec-2025 legacy sums
 *   include 8 voided and 2 draft invoices, yet ERO described voiding as the
 *   normal way to cancel — which points the other way. `invoiceStatusRule` is
 *   therefore required config with no default: pass `postEveryStatus` to
 *   reproduce the legacy file, or `postPaidAndOpenOnly` for the behaviour we
 *   expect finance to confirm. An excluded invoice yields `[]`, exactly like
 *   the excluded customer.
 *
 * Zero-amount lines pass through and will emit zero-amount JE lines. No
 * reference batch contains one, so whether the legacy process skips them (and
 * whether Intacct accepts them) is unobserved — revisit on first occurrence.
 *
 * `customer` passes through verbatim — AutoHub's Intacct customer master is
 * keyed on the raw `cus_*` id, and 4 Aug confirmed `customer` is a *fixed*
 * dimension, so every id must already exist in the target company. `customer_name`
 * feeds the legacy `SERVICE_PROVIDER` column, which is emitted only when a
 * tenant profile names a field for it (Q3, two answers on record).
 */

import type { ArInvoiceLineInput } from '../types.js';

/** The subset of a Stripe invoice the normalizer reads. */
export interface StripeInvoice {
  readonly id: string;
  readonly customer: string;
  /** `draft` | `open` | `paid` | `void` | `uncollectible`. Drives Q13 filtering. */
  readonly status?: string;
  readonly customer_name?: string | null;
  /** Stripe's document number. Only used when Sage keeps the same sequence. */
  readonly number?: string;
  /** Unix seconds. Q1: this is the invoice-date source field. */
  readonly created: number;
  /**
   * Unix seconds. Present on `send_invoice` invoices; absent on
   * `charge_automatically`. Only the AR sub-ledger path needs it — a journal
   * entry has no due date.
   */
  readonly due_date?: number | null;
  readonly currency: string;
  /**
   * Integer cents, pre-discount. Optional: when present together with
   * `total`, enables the invoice-level consistency check below.
   */
  readonly subtotal?: number;
  /** Integer cents, post-discount. */
  readonly total?: number;
  readonly lines: { readonly data: readonly StripeInvoiceLine[] };
  /**
   * Set by Leg B on every invoice it creates from a Sage invoice. Read by
   * {@link sageOriginKey} — see there for why this matters.
   */
  readonly metadata?: Readonly<Record<string, string>>;
}

/**
 * The Sage invoice this Stripe invoice was created *from*, if any.
 *
 * Mirror of the `referenceNumber` guard in `normalizeSageInvoice`, and it
 * exists for the same reason. Leg B stamps `sage_invoice_id` on everything it
 * creates; until now nothing on the Leg A side read it, so a hand-made Sage
 * invoice went Sage 1204 -> Stripe -> Sage 1205 and finance saw a duplicate.
 *
 * The first loop was this exact mistake in the other direction: a marker
 * written and never read. Fixing one side left the other side unguarded.
 */
export function sageOriginKey(invoice: StripeInvoice): string | undefined {
  const id = invoice.metadata?.['sage_invoice_id'];
  return typeof id === 'string' && id.trim() !== '' ? id.trim() : undefined;
}

export interface StripeInvoiceLine {
  readonly id: string;
  /** Integer cents. Whether this is pre- or post-discount is exactly Q2. */
  readonly amount: number;
  readonly currency: string;
  readonly discount_amounts?: readonly { readonly amount: number }[];
  /** Legacy Invoice API: `price.id` / `price.product`. */
  readonly price?: { readonly id: string; readonly product: string } | null;
  /**
   * Invoices API 2024+: catalog ids live under `pricing.price_details`.
   * Webhook payloads from newer API versions omit `price`.
   */
  readonly pricing?: {
    readonly price_details?: {
      readonly price?: string;
      readonly product?: string;
    };
  };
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

/**
 * Q6 — AutoHub's own house account (arnaud@autohub.io, invoices `3D65A4DA-*`),
 * excluded from the AR entry. Its settlements still flow through the activity
 * entry, so this exclusion belongs here and not in the activity pipeline.
 */
export const EXCLUDED_CUSTOMER_ID = 'cus_IH9PQvVo0O2Gjq';

/**
 * Q13 decision point: does an invoice with this status belong in the AR entry?
 * A missing status is passed through as `undefined` for the rule to judge.
 */
export type InvoiceStatusRule = (status: string | undefined) => boolean;

/**
 * Reproduces the Dec-2025 legacy file, which includes 8 voided and 2 draft
 * invoices in its receivable totals. Use this for parity work.
 */
export const postEveryStatus: InvoiceStatusRule = () => true;

/**
 * The behaviour we expect finance to confirm: only live invoices post. ERO
 * described voiding as the normal way to cancel, which implies voided and
 * draft invoices do not belong in revenue.
 */
export const postPaidAndOpenOnly: InvoiceStatusRule = (status) =>
  status === 'paid' || status === 'open';

/**
 * The confirmed AutoHub invoice-date timezone (Q1, ruled 3 Aug 2026).
 * TotalUptime is not covered by this ruling.
 */
export const AUTOHUB_INVOICE_TIMEZONE = 'UTC';

export interface NormalizeConfig {
  /** Stripe price ID or product ID → Sage item code (`PR-xxx`). Price wins. */
  readonly itemMap: ReadonlyMap<string, string>;
  /**
   * Demo/sandbox only. When a line has no mapped price/product (Leg B invoices
   * are amount-only), post against this Sage item instead of failing.
   * Leave unset in production so unmapped catalogue items still fail loud.
   */
  readonly defaultItemCode?: string;
  /** Q2: which derivation applies. Pass `amountIsNet` or `amountIsGross`. */
  readonly amountDerivation: AmountDerivation;
  /**
   * Unix seconds → ISO `YYYY-MM-DD` invoice date. For AutoHub pass
   * `invoiceDateOfUtc` (Q1, ruled UTC on 3 Aug 2026). Still required rather
   * than defaulted: the choice moves late-evening invoices across month-end
   * batch boundaries, so it stays a visible decision per call site.
   */
  readonly invoiceDateOf: (createdEpochSeconds: number) => string;
  /**
   * Q13: which statuses post. Required rather than defaulted — the answer
   * changes posted receivable totals, so it must be a visible decision.
   */
  readonly invoiceStatusRule: InvoiceStatusRule;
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
 * An excluded customer — or a status the rule rejects — yields `[]`. Whether same-(customer, item, date) lines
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
  if (!config.invoiceStatusRule(invoice.status)) return [];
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

    // Discounts must be non-negative integers. Line amount may be negative (Q7
    // credit on the same customer) but not mixed with a discount on that line.
    const discountAmounts = (line.discount_amounts ?? []).map((d) => d.amount);
    const discountTotal = discountAmounts.reduce((sum, d) => sum + d, 0);
    if (!Number.isInteger(line.amount)) {
      throw new NormalizeError('NORM_INVALID_AMOUNT', `${where}: non-integer cents (${String(line.amount)})`);
    }
    for (const cents of discountAmounts) {
      if (!Number.isInteger(cents)) {
        throw new NormalizeError('NORM_INVALID_AMOUNT', `${where}: non-integer cents (${String(cents)})`);
      }
      if (cents < 0) {
        throw new NormalizeError(
          'NORM_NEGATIVE_AMOUNT',
          `${where}: negative discount (${String(cents)})`,
        );
      }
    }
    if (line.amount < 0 && discountTotal !== 0) {
      throw new NormalizeError(
        'NORM_NEGATIVE_AMOUNT',
        `${where}: credit line ${String(line.amount)} has discounts; post the credit without a discount split`,
      );
    }

    const priceId = line.price?.id ?? line.pricing?.price_details?.price;
    const productId = line.price?.product ?? line.pricing?.price_details?.product;
    const mapped =
      (priceId !== undefined ? config.itemMap.get(priceId) : undefined) ??
      (productId !== undefined ? config.itemMap.get(productId) : undefined);
    const fallback = config.defaultItemCode !== undefined && config.defaultItemCode !== '' ? config.defaultItemCode : undefined;
    const itemCode = mapped ?? fallback;
    if (itemCode === undefined) {
      throw new NormalizeError(
        'NORM_UNMAPPED_ITEM',
        `${where}: no item mapping for price ${priceId ?? '(none)'} / product ${productId ?? '(none)'}`,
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
 * The blessed `invoiceDateOf` for AutoHub: `invoice.created` read in UTC
 * (Q1, ruled 3 Aug 2026 — consistent with the Dec-2025 workings workbook,
 * whose month keys all come from its UTC date column).
 */
export function invoiceDateOfUtc(epochSeconds: number): string {
  return dateInTimeZone(epochSeconds, AUTOHUB_INVOICE_TIMEZONE);
}

/**
 * Unix seconds → the calendar date in an IANA timezone, ISO `YYYY-MM-DD`.
 * The building block behind `invoiceDateOfUtc`, kept general because
 * TotalUptime is not covered by the AutoHub timezone ruling.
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
