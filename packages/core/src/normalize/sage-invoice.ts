/**
 * Normalizer — Sage Intacct AR invoices in, Stripe collection drafts out.
 *
 * Leg B (Joshua, 13 Aug 2026): an invoice that already exists in Sage should
 * produce a Stripe request to collect payment. AutoHub historically raises
 * invoices in Stripe (mapping spec §8); this path is the sandbox reverse
 * flow so both legs can be demonstrated.
 *
 * Sage is the amount source of truth. Customer ids that are already Stripe
 * `cus_*` pass through (the same identity AutoHub uses on Leg A). Anything
 * else must be in `customerMap`. Item codes are carried as line descriptions;
 * they are not required to resolve to a Stripe Price — charging a Sage amount
 * against a Stripe catalog price would silently disagree when the two differ.
 */

import { MoneyParseError, parseAmountToCents } from '../money.js';

/** The subset of an Intacct AR invoice the normalizer reads. */
export interface SageArInvoice {
  /** Intacct record key — stable, used as the idempotency id. */
  readonly id: string;
  /** Document number shown in the Sage UI, when present. */
  readonly number: string;
  readonly customerId: string;
  /** Intacct state, compared case-insensitively. Only `posted` is collected. */
  readonly state: string;
  /** ISO `YYYY-MM-DD`. */
  readonly invoiceDate: string;
  readonly currency: string;
  /** Header location, when Intacct supplies one. */
  readonly locationId?: string;
  /** Display name when Intacct nested it on `customer`. */
  readonly customerName?: string;
  /**
   * Sage's reference field. Carries the Stripe `in_…` id whenever this invoice
   * already has a Stripe counterpart — written by Leg A when it replicates a
   * Stripe invoice, and written back by Leg B after it creates one. Either way
   * its presence means "do not create a Stripe invoice for this".
   */
  readonly referenceNumber?: string;
  /** Header total, used only when `lines` is empty. */
  readonly totalAmount?: string | number;
  readonly lines: readonly SageArInvoiceLine[];
}

export interface SageArInvoiceLine {
  readonly id: string;
  readonly itemCode?: string;
  readonly description: string;
  /**
   * Dollar amount as Intacct sent it (`"500.00"` or `500`). Converted to
   * integer cents once, here.
   */
  readonly amount: string | number;
  readonly locationId?: string;
}

export interface SageNormalizeConfig {
  /**
   * Sage customer id → Stripe `cus_*`. Used when the Sage id is not already
   * a Stripe customer. Empty is allowed: then only `cus_*` ids pass.
   */
  readonly customerMap: ReadonlyMap<string, string>;
  /**
   * When set, invoices whose header and every line live on a different
   * location are skipped. Matches Leg A's tenant location filter.
   */
  readonly locationId?: string;
  /**
   * Stripe `cus_*` or Sage customer id → `send_invoice` | `charge_automatically`.
   * Missing keys default to `send_invoice` (hosted link, no auto-charge).
   */
  readonly collectionMethods?: ReadonlyMap<string, string>;
}

export type SageNormalizeErrorCode =
  | 'SAGE_UNSUPPORTED_CURRENCY'
  | 'SAGE_UNMAPPED_CUSTOMER'
  | 'SAGE_INVALID_AMOUNT'
  | 'SAGE_MISSING_FIELD'
  | 'SAGE_NEGATIVE_AMOUNT';

export class SageNormalizeError extends Error {
  override readonly name = 'SageNormalizeError';
  constructor(
    readonly code: SageNormalizeErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface StripeCollectionLine {
  readonly sageLineId: string;
  readonly description: string;
  readonly amountCents: number;
}

export type StripeCollectionMethod = 'send_invoice' | 'charge_automatically';

/** Ready to hand to a Stripe invoice poster. */
export interface StripeCollectionDraft {
  readonly sageInvoiceId: string;
  readonly sageInvoiceNumber: string;
  /** Sage customer id as it appears in Intacct (`TUC-…` or `cus_*`). */
  readonly sageCustomerId: string;
  /** Stripe `cus_*` after mapping. */
  readonly customerId: string;
  readonly customerName: string;
  readonly collectionMethod: StripeCollectionMethod;
  readonly currency: 'usd';
  readonly invoiceDate: string;
  readonly lines: readonly StripeCollectionLine[];
}

/** Apps Script Auto Charge yes/no. Unknown or empty → hosted invoice, no charge. */
export function collectionMethodFor(
  stripeCustomerId: string,
  sageCustomerId: string,
  map: ReadonlyMap<string, string> | undefined,
): StripeCollectionMethod {
  const raw = map?.get(stripeCustomerId) ?? map?.get(sageCustomerId) ?? '';
  return raw.trim() === 'charge_automatically' ? 'charge_automatically' : 'send_invoice';
}

export type SageNormalizeResult =
  | { readonly kind: 'draft'; readonly draft: StripeCollectionDraft }
  | { readonly kind: 'skip'; readonly reason: string };

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Stripe invoice ids are `in_` plus base62. Nothing else lands in this field. */
const STRIPE_INVOICE_ID = /^in_[A-Za-z0-9]+$/;

/**
 * Posted invoices become a collection draft. Draft/paid/other states, a
 * location mismatch, and a zero total are skips rather than errors — they
 * are expected on a poll, not a mapping failure.
 */
export function normalizeSageInvoice(
  invoice: SageArInvoice,
  config: SageNormalizeConfig,
): SageNormalizeResult {
  if (invoice.id === '') {
    throw new SageNormalizeError('SAGE_MISSING_FIELD', 'Sage invoice has no id/key');
  }
  if (invoice.customerId === '') {
    throw new SageNormalizeError(
      'SAGE_MISSING_FIELD',
      `${invoice.id}: invoice has no customer`,
    );
  }

  const state = invoice.state.trim().toLowerCase();
  if (state !== 'posted') {
    return { kind: 'skip', reason: `state ${invoice.state || '(empty)'} is not posted` };
  }

  // Loop guard. Leg A replicates a Stripe invoice into the AR sub-ledger and
  // stamps the Stripe id here; Leg B stamps the same field after creating a
  // Stripe invoice. Either way the invoice already has a Stripe counterpart,
  // and collecting it again would create a second one.
  //
  // Without this the two legs feed each other: Leg A writes an AR invoice, the
  // Intacct webhook fires, Leg B reads it as Sage-origin and creates a Stripe
  // invoice, which finalizes and comes back to Leg A. That ran unnoticed on
  // emsofttech-imp for eleven hours on 20 Aug 2026 and produced 1,093 Sage
  // invoices and 1,125 Stripe ones. It was invisible because `referenceNumber`
  // was not parsed at all, so Leg B could not see the marker Leg A was writing.
  const reference = invoice.referenceNumber?.trim() ?? '';
  if (STRIPE_INVOICE_ID.test(reference)) {
    return {
      kind: 'skip',
      reason: `already has a Stripe invoice (${reference}) — refusing to create a second`,
    };
  }

  if (config.locationId !== undefined && config.locationId !== '') {
    const ids = locationIdsOf(invoice);
    if (ids.length > 0 && !ids.includes(config.locationId)) {
      return {
        kind: 'skip',
        reason: `location ${ids.join(',')} is not ${config.locationId}`,
      };
    }
  }

  requireUsd(invoice.currency, invoice.id);

  if (!ISO_DATE.test(invoice.invoiceDate)) {
    throw new SageNormalizeError(
      'SAGE_MISSING_FIELD',
      `${invoice.id}: invoiceDate ${JSON.stringify(invoice.invoiceDate)} is not YYYY-MM-DD`,
    );
  }

  const customerId = resolveCustomer(invoice.customerId, config.customerMap, invoice.id);
  const lines = (invoice.lines.length > 0 ? invoice.lines : [headerAsLine(invoice)]).map((line) =>
    normalizeLine(invoice.id, line),
  );

  const total = lines.reduce((sum, line) => sum + line.amountCents, 0);
  if (total === 0) {
    return { kind: 'skip', reason: 'zero-amount invoice' };
  }

  return {
    kind: 'draft',
    draft: {
      sageInvoiceId: invoice.id,
      sageInvoiceNumber: invoice.number === '' ? invoice.id : invoice.number,
      sageCustomerId: invoice.customerId,
      customerId,
      customerName: invoice.customerName?.trim() ?? '',
      collectionMethod: collectionMethodFor(customerId, invoice.customerId, config.collectionMethods),
      currency: 'usd',
      invoiceDate: invoice.invoiceDate,
      lines,
    },
  };
}

function resolveCustomer(
  sageCustomerId: string,
  map: ReadonlyMap<string, string>,
  invoiceId: string,
): string {
  const mapped = map.get(sageCustomerId);
  if (mapped !== undefined && mapped !== '') return mapped;
  if (sageCustomerId.startsWith('cus_')) return sageCustomerId;
  throw new SageNormalizeError(
    'SAGE_UNMAPPED_CUSTOMER',
    `${invoiceId}: Sage customer ${sageCustomerId} is not a Stripe cus_* and has no CUSTOMER_MAP_JSON entry`,
  );
}

function normalizeLine(invoiceId: string, line: SageArInvoiceLine): StripeCollectionLine {
  const where = `${invoiceId}/${line.id}`;
  let amountCents: number;
  try {
    amountCents = centsOf(line.amount);
  } catch (error) {
    const raw = error instanceof MoneyParseError ? error.raw : String(line.amount);
    throw new SageNormalizeError('SAGE_INVALID_AMOUNT', `${where}: not a valid amount (${raw})`);
  }
  if (!Number.isInteger(amountCents)) {
    throw new SageNormalizeError('SAGE_INVALID_AMOUNT', `${where}: non-integer cents (${String(amountCents)})`);
  }
  if (amountCents < 0) {
    throw new SageNormalizeError(
      'SAGE_NEGATIVE_AMOUNT',
      `${where}: negative amount (${String(amountCents)}); credit memos are out of scope`,
    );
  }

  const item = line.itemCode !== undefined && line.itemCode !== '' ? line.itemCode : undefined;
  const description =
    line.description !== '' ? line.description : (item ?? `Sage line ${line.id}`);

  return {
    sageLineId: line.id === '' ? `line-${where}` : line.id,
    description: item !== undefined && !description.includes(item) ? `${item} ${description}` : description,
    amountCents,
  };
}

function centsOf(raw: string | number): number {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw new MoneyParseError(String(raw));
    return parseAmountToCents(raw.toFixed(2));
  }
  return parseAmountToCents(raw);
}

function headerAsLine(invoice: SageArInvoice): SageArInvoiceLine {
  return {
    id: 'header',
    description: invoice.number === '' ? `Sage invoice ${invoice.id}` : invoice.number,
    amount: invoice.totalAmount ?? 0,
  };
}

function locationIdsOf(invoice: SageArInvoice): string[] {
  const ids: string[] = [];
  if (invoice.locationId !== undefined && invoice.locationId !== '') ids.push(invoice.locationId);
  for (const line of invoice.lines) {
    if (line.locationId !== undefined && line.locationId !== '') ids.push(line.locationId);
  }
  return [...new Set(ids)];
}

function requireUsd(currency: string, where: string): void {
  if (currency.trim().toLowerCase() !== 'usd') {
    throw new SageNormalizeError(
      'SAGE_UNSUPPORTED_CURRENCY',
      `${where}: currency ${currency}, USD-only (same assumption as Leg A Q9)`,
    );
  }
}
