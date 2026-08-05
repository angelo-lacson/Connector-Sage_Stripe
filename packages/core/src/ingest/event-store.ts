/**
 * Event store — what holds finalized invoices between the webhook arriving and
 * the weekly batch being built.
 *
 * This was the one structural gap left in the pipeline. Everything else was
 * present: the webhook edge verifies and classifies, and `runArBatch` takes an
 * array of invoices and posts them. Nothing joined the two, because a batch
 * covers a week and the events arrive one at a time across that week.
 *
 * Two independent duplicate problems, deliberately handled differently:
 *
 * 1. **Stripe delivers at least once.** The same `evt_*` may arrive several
 *    times, and a 500 on our side guarantees it. `record` is therefore
 *    idempotent and reports whether the event was new, so a redelivery is a
 *    no-op rather than a second invoice in the batch.
 * 2. **The same invoice may arrive under different event ids.** Rare, but a
 *    replay of history or a manual resend produces exactly this. Storage is
 *    therefore keyed on `(windowId, invoiceId)` — not on `eventId` — so the
 *    later event *replaces* the earlier record instead of adding a duplicate.
 *    `eventId` is kept for traceability, not identity.
 *
 * The posting ledger remains the backstop: even if a duplicate invoice reached
 * a batch, its lines would be recognised as already posted. Belt and braces,
 * because double-posting a receivable is the failure that matters.
 *
 * **Window assignment happens at ingest**, not at batch time, so a late event
 * lands in the window it belongs to rather than whichever window is current.
 * The caller must derive `windowId` with the *same* `invoiceDateOf` rule the
 * normalizer uses — if it drifts, `runArBatch`'s window guard rejects the batch
 * rather than posting into the wrong period.
 *
 * No clock here: core stays pure, so retention is the adapter's concern.
 *
 * DynamoDB mapping for the eventual adapter:
 *   PK = `windowId`, SK = `invoiceId` — so `listForWindow` is a single Query
 *   rather than a scan, which is the whole reason for that key choice.
 *   Attributes: `eventId`, `invoice` (JSON), plus adapter-owned `receivedAt`
 *   and a TTL once finance confirms how long raw events should be kept.
 *   - record         → PutItem (unconditional; last writer wins by design)
 *   - listForWindow  → Query on PK, paginated
 */

import type { StripeInvoice } from '../normalize/stripe-invoice.js';

export interface StoredInvoiceEvent {
  /** Stripe's `evt_*`. Traceability only — never the identity of the record. */
  readonly eventId: string;
  /** Stripe's `in_*`. Identity, together with `windowId`. */
  readonly invoiceId: string;
  /** Batch window the invoice belongs to, e.g. `2025-12-W5`. */
  readonly windowId: string;
  readonly invoice: StripeInvoice;
}

export interface EventStore {
  /**
   * Store an invoice against its window. Idempotent per `(windowId,
   * invoiceId)`. Resolves `true` when the record is new, `false` when it
   * replaced an existing one — useful for spotting a flood of redeliveries.
   */
  record(event: StoredInvoiceEvent): Promise<boolean>;

  /** Everything recorded for a window, for batch assembly. */
  listForWindow(windowId: string): Promise<StoredInvoiceEvent[]>;
}

export type EventStoreErrorCode = 'STORE_INVALID_KEY';

export class EventStoreError extends Error {
  override readonly name = 'EventStoreError';
  constructor(
    readonly code: EventStoreErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Reference implementation of the port's semantics; the DynamoDB adapter must
 * behave identically. Also the test double for pipeline tests.
 */
export class InMemoryEventStore implements EventStore {
  /** windowId → invoiceId → event. Mirrors the intended PK/SK layout. */
  private readonly windows = new Map<string, Map<string, StoredInvoiceEvent>>();

  record(event: StoredInvoiceEvent): Promise<boolean> {
    for (const [field, value] of [
      ['eventId', event.eventId],
      ['invoiceId', event.invoiceId],
      ['windowId', event.windowId],
    ] as const) {
      if (value === '') {
        throw new EventStoreError('STORE_INVALID_KEY', `${field} must not be empty`);
      }
    }

    const window = this.windows.get(event.windowId) ?? new Map<string, StoredInvoiceEvent>();
    const isNew = !window.has(event.invoiceId);
    window.set(event.invoiceId, event);
    this.windows.set(event.windowId, window);
    return Promise.resolve(isNew);
  }

  listForWindow(windowId: string): Promise<StoredInvoiceEvent[]> {
    return Promise.resolve([...(this.windows.get(windowId)?.values() ?? [])]);
  }
}
