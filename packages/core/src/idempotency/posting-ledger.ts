/**
 * Posting ledger — the "have I already emitted this line?" layer that makes
 * webhook replays, SQS redeliveries and Lambda retries safe.
 *
 * The idempotency key is `(je_template, stripe_invoice_id, line_id)` per
 * mapping spec §4. Deliberately NOT in the key: `posting_date` — it is a
 * batch-derived value, identical across all lines, and it changes if the
 * timing configuration changes.
 *
 * Lifecycle per key: unclaimed → pending → posted.
 *
 * - `claim` before building a batch: only claimed keys may be included.
 *   Claiming is per-key, not all-or-nothing — a partially duplicate batch
 *   posts its novel lines and skips the rest.
 * - `markPosted` after Intacct accepts the batch, recording the Intacct
 *   journal reference. Retrying with the same reference is a no-op, so a
 *   crash between Intacct accepting and the ledger update is recoverable;
 *   a *different* reference for a posted key is a conflict and throws —
 *   that would mean the same line landed in Intacct twice.
 * - `release` when the post fails: pending keys become claimable again.
 *   Releasing a posted key throws (nothing may ever be un-posted); releasing
 *   an unknown key is a no-op so failure handlers can be written naively.
 *
 * A crash between `claim` and `markPosted`/`release` leaves keys stuck
 * pending. This port keeps no clock (core is pure), so lease expiry is the
 * adapter's concern — see below.
 *
 * DynamoDB mapping for the eventual adapter (Phase 1 runs on DynamoDB):
 *   Table: PK = the posting key (S). Attributes: `state` (pending|posted),
 *   `windowId`, `intacctRef`, plus adapter-owned `claimedAt`/`postedAt`.
 *   - claim       → per-key PutItem, ConditionExpression attribute_not_exists(PK)
 *   - markPosted  → UpdateItem, condition `state = pending OR
 *                   (state = posted AND intacctRef = :ref)`
 *   - release     → DeleteItem, condition `state = pending`
 *   Stuck-pending recovery (lease expiry on `claimedAt`) is adapter future
 *   work; the port semantics above do not change.
 */

/** Grows as the activity/payout entries and reverse flow come into scope. */
export type JeTemplate =
  | 'GL-AR'
  /** Stripe invoice replicated into the Intacct AR sub-ledger. Ref = Sage key. */
  | 'SAGE-ARINV'
  | 'SAGE-STRIPE'
  | 'SAGE-CASH'
  /** Reversal of a replicated invoice or its payment, after a Stripe void. */
  | 'SAGE-REVERSE'
  | 'GL-ACTIVITY'
  | 'GL-BALANCE'
  | 'GL-BANK';

export type LedgerState = 'pending' | 'posted';

export interface LedgerRecord {
  readonly key: string;
  readonly state: LedgerState;
  /** The batch window that claimed the key, e.g. `2025-12-W5`. */
  readonly windowId: string;
  /** Intacct journal-entry reference; present once posted. */
  readonly intacctRef?: string;
}

export interface ClaimOutcome {
  /** Newly claimed — include these lines in the batch being built. */
  readonly claimed: readonly string[];
  /** Claimed by an unfinished (or crashed) run — skip now, investigate if persistent. */
  readonly alreadyPending: readonly string[];
  /** Posted to Intacct in a previous run — skip forever. */
  readonly alreadyPosted: readonly string[];
}

export interface PostingLedger {
  claim(keys: readonly string[], windowId: string): Promise<ClaimOutcome>;
  markPosted(keys: readonly string[], intacctRef: string): Promise<void>;
  release(keys: readonly string[]): Promise<void>;
  /** Observability/tests; not part of the posting flow. */
  get(key: string): Promise<LedgerRecord | undefined>;
}

export type LedgerErrorCode =
  | 'LEDGER_INVALID_KEY'
  | 'LEDGER_UNKNOWN_KEY'
  | 'LEDGER_REF_CONFLICT'
  | 'LEDGER_ALREADY_POSTED';

export class LedgerError extends Error {
  override readonly name = 'LedgerError';
  constructor(
    readonly code: LedgerErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** `postingKey('GL-AR', 'in_x', 'il_y')` → `GL-AR#in_x#il_y`. */
export function postingKey(template: JeTemplate, stripeInvoiceId: string, stripeLineId: string): string {
  for (const part of [stripeInvoiceId, stripeLineId]) {
    if (part === '' || part.includes('#')) {
      throw new LedgerError('LEDGER_INVALID_KEY', `bad key part: ${JSON.stringify(part)}`);
    }
  }
  return `${template}#${stripeInvoiceId}#${stripeLineId}`;
}

/**
 * Reference implementation of the port semantics; the DynamoDB adapter must
 * behave identically. Also the test double for pipeline tests.
 */
export class InMemoryPostingLedger implements PostingLedger {
  private readonly records = new Map<string, LedgerRecord>();

  async claim(keys: readonly string[], windowId: string): Promise<ClaimOutcome> {
    const claimed: string[] = [];
    const alreadyPending: string[] = [];
    const alreadyPosted: string[] = [];
    for (const key of keys) {
      const existing = this.records.get(key);
      if (existing === undefined) {
        this.records.set(key, { key, state: 'pending', windowId });
        claimed.push(key);
      } else if (existing.state === 'pending') {
        alreadyPending.push(key);
      } else {
        alreadyPosted.push(key);
      }
    }
    return { claimed, alreadyPending, alreadyPosted };
  }

  async markPosted(keys: readonly string[], intacctRef: string): Promise<void> {
    for (const key of keys) {
      const existing = this.records.get(key);
      if (existing === undefined) {
        throw new LedgerError('LEDGER_UNKNOWN_KEY', `markPosted on unclaimed key ${key}`);
      }
      if (existing.state === 'posted' && existing.intacctRef !== intacctRef) {
        throw new LedgerError(
          'LEDGER_REF_CONFLICT',
          `${key} already posted as ${existing.intacctRef ?? '(none)'}, refusing ${intacctRef}`,
        );
      }
      this.records.set(key, { ...existing, state: 'posted', intacctRef });
    }
  }

  async release(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      const existing = this.records.get(key);
      if (existing === undefined) continue;
      if (existing.state === 'posted') {
        throw new LedgerError('LEDGER_ALREADY_POSTED', `refusing to release posted key ${key}`);
      }
      this.records.delete(key);
    }
  }

  async get(key: string): Promise<LedgerRecord | undefined> {
    return this.records.get(key);
  }
}
