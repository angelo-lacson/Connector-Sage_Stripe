/**
 * Where a journal entry is posted: the journal symbol, the two GL accounts and
 * the location dimension.
 *
 * These are **per-tenant**, not universal. The values below are read off the
 * Dec-2025 `Upload JE template Dec Week 5.csv`, which the 4 Aug 2026 StratFin
 * call established was produced in **ERO's/Consero's** Intacct company — the
 * company Emergence can reach has no AutoHub entity and no location `200` at
 * all. So the parity gate proves we reproduce the accounting *shape* correctly;
 * it says nothing about whether these identifiers are valid wherever we
 * eventually post. Keeping them in a profile is what lets those two facts
 * coexist.
 */
export interface TenantProfile {
  /** Human-readable id for logs and test names, e.g. `ero-autohub`. */
  readonly name: string;
  /** Intacct journal symbol. Case and punctuation must match exactly. */
  readonly journal: string;
  /** Receivable account. Called "Stripe receivable" but is ordinary AR (Q11). */
  readonly arAccount: string;
  /** Deferred revenue — carries both the gross credit and the discount debit. */
  readonly deferredRevenueAccount: string;
  /** Stripe wallet (money sitting in Stripe, not yet paid out). Activity Dr. */
  readonly stripeBalanceAccount: string;
  /** Merchant fees. Activity Dr. Never a bank cash account (`10000`–`10020`). */
  readonly feeAccount: string;
  /**
   * Mercury bank cash. Bank-payout Dr. Unset → match still runs, no JE
   * (same contract as an unnamed balance-control contra).
   */
  readonly bankAccount?: string | undefined;
  /**
   * Balance-control contra. Unset on purpose: finance has not named the
   * account, so a residual is stored and no JE is invented.
   */
  readonly balanceContraAccount?: string | undefined;
  readonly locationId: string;
  /**
   * Q3 is unresolved: `SERVICE_PROVIDER` is free text in the company ERO posts
   * to, but Mohit says it does not exist in Emergence's company. Set this to
   * the REST field name to emit it, or leave it undefined to omit the field.
   * The field name itself is unverified — no REST equivalent has been confirmed.
   */
  readonly serviceProviderField?: string | undefined;
}

/**
 * The profile that reproduces the December reference file. Used by the parity
 * gate, and the only profile with evidence behind it.
 */
export const ERO_AUTOHUB_PROFILE: TenantProfile = {
  name: 'ero-autohub',
  journal: 'GL-AR',
  arAccount: '11001',
  deferredRevenueAccount: '23000',
  stripeBalanceAccount: '10022',
  feeAccount: '67010',
  bankAccount: '10000',
  locationId: '200',
  serviceProviderField: undefined,
};

/** @deprecated Prefer `TenantProfile`. Retained so existing call sites read clearly. */
export const GL_AR_JOURNAL = ERO_AUTOHUB_PROFILE.journal;
export const ACCT_ACCOUNTS_RECEIVABLE = ERO_AUTOHUB_PROFILE.arAccount;
export const ACCT_DEFERRED_REVENUE = ERO_AUTOHUB_PROFILE.deferredRevenueAccount;
export const LOCATION_AUTOHUB = ERO_AUTOHUB_PROFILE.locationId;

/** Which leg of a generated journal line this is. */
export type ArLeg = 'ar-net' | 'discount' | 'gross';
export type ActivityLeg = 'activity-ar' | 'activity-fee' | 'activity-wallet';
export type BalanceLeg = 'balance-contra' | 'balance-wallet';
export type BankLeg = 'bank-bank' | 'bank-wallet';
export type JeLeg = ArLeg | ActivityLeg | BalanceLeg | BankLeg;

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
  /** Journal, accounts and location for the company being posted to. */
  readonly tenant: TenantProfile;
}

/**
 * One Stripe settlement (balance transaction) ready for the activity JE.
 *
 * Customer-level, no item. The dummy AR customer is included here (Q6).
 * `netCents` is always `grossCents - feeCents` — fees come from the row,
 * never a rate.
 */
export interface ActivitySettlementInput {
  readonly balanceTransactionId: string;
  /** Empty on `stripe_fee` rows that have no customer. */
  readonly customerId: string;
  readonly customerName: string;
  readonly category: string;
  /** ISO `YYYY-MM-DD` UTC — lands in the line memo. */
  readonly createdDate: string;
  readonly grossCents: number;
  readonly feeCents: number;
}

export interface BalanceSummary {
  readonly startingBalanceCents: number;
  readonly activityCents: number;
  readonly payoutsCents: number;
  readonly endingBalanceCents: number;
}

/** Stripe `payout.paid` — money leaving the Stripe wallet for the bank. */
export interface StripePayoutInput {
  readonly payoutId: string;
  /** Positive cents paid out. */
  readonly amountCents: number;
  /** ISO `YYYY-MM-DD` UTC from `arrival_date` (else `created`). */
  readonly arrivalDate: string;
}

/** One Mercury bank deposit (REST, webhook, or operator-seeded for sandbox). */
export interface MercuryDeposit {
  readonly depositId: string;
  readonly amountCents: number;
  readonly postedDate: string;
  readonly counterparty: string;
}

export interface PayoutMatch {
  readonly payout: StripePayoutInput;
  readonly deposit: MercuryDeposit;
}

/** `starting + activity + payouts − ending`. Zero when Stripe's books tie. */
export function balanceResidualCents(summary: BalanceSummary): number {
  return summary.startingBalanceCents + summary.activityCents + summary.payoutsCents - summary.endingBalanceCents;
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
    readonly leg: JeLeg;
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
