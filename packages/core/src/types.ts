/** Intacct GL accounts and dimensions used by the AutoHub (consero) profile.
 *
 * UNVERIFIED IN THE LIVE TENANT. These values are read off the Dec 2025
 * `Upload JE template Dec Week 5.csv` and must be confirmed against the Intacct
 * sandbox before any live posting (PRD open item A2).
 */
export const GL_AR_JOURNAL = 'GL-AR';
export const ACCT_ACCOUNTS_RECEIVABLE = '11001';
export const ACCT_DEFERRED_REVENUE = '23000';
export const LOCATION_AUTOHUB = '200';

/** Which leg of the AR triplet a generated line represents. */
export type ArLeg = 'ar-net' | 'discount' | 'gross';

/**
 * One invoice line, already normalized and mapped, ready for JE building.
 *
 * `itemCode` is the Intacct item (`PR-xxx`) that lands in `GLENTRY_ITEMID` —
 * confirmed from the template, where `REFERENCE_NO` is empty on all 343 rows.
 *
 * `customerId` is the raw Stripe `cus_*`. For AutoHub the Intacct customer
 * master is keyed on the Stripe id, so mapping is an identity passthrough
 * rather than a lookup.
 */
export interface ArInvoiceLineInput {
  readonly stripeInvoiceId: string;
  readonly stripeLineId: string;
  readonly customerId: string;
  readonly customerName: string;
  readonly itemCode: string;
  /** ISO `YYYY-MM-DD`. The invoice date, which lands in `MEMO`. */
  readonly invoiceDate: string;
  readonly grossCents: number;
  readonly discountCents: number;
}

export interface ArBatchContext {
  /** ISO `YYYY-MM-DD`. Batch window end — becomes the JE posting date. */
  readonly postingDate: string;
  readonly description: string;
  readonly locationId: string;
}

/** A single generated journal-entry line. */
export interface JournalLine {
  readonly journal: string;
  readonly postingDate: string;
  readonly description: string;
  readonly memo: string;
  readonly itemCode: string;
  readonly lineNo: number;
  readonly accountNo: string;
  readonly debitCents: number | null;
  readonly creditCents: number | null;
  readonly locationId: string;
  readonly customerId: string;
  readonly serviceProvider: string;
  /** Provenance — drives the idempotency key and makes diffs explainable. */
  readonly source: {
    readonly invoiceId: string;
    readonly lineId: string;
    readonly leg: ArLeg;
  };
}

export type JeErrorCode = 'JE_UNBALANCED' | 'JE_INVALID_DISCOUNT' | 'JE_INVALID_AMOUNT';

export class JeBuildError extends Error {
  override readonly name = 'JeBuildError';
  constructor(
    readonly code: JeErrorCode,
    message: string,
  ) {
    super(message);
  }
}
