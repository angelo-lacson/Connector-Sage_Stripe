import { describe, expect, it } from 'vitest';

import {
  EventStoreError,
  InMemoryEventStore,
  type StoredInvoiceEvent,
} from '../src/ingest/event-store.js';
import { invoiceDateOfUtc, type StripeInvoice } from '../src/normalize/stripe-invoice.js';
import { windowFor } from '../src/batching/window.js';

function invoice(id: string, created = Date.UTC(2025, 11, 29, 15) / 1000): StripeInvoice {
  return {
    id,
    customer: `cus_${id}`,
    status: 'open',
    created,
    currency: 'usd',
    lines: { data: [{ id: `il_${id}`, amount: 95000, currency: 'usd' }] },
  };
}

/** Mirrors what an ingest handler does: window from the same rule the normalizer uses. */
function stored(eventId: string, inv: StripeInvoice): StoredInvoiceEvent {
  return {
    eventId,
    invoiceId: inv.id,
    windowId: windowFor(invoiceDateOfUtc(inv.created)).id,
    invoice: inv,
  };
}

describe('InMemoryEventStore', () => {
  it('accumulates invoices across a window, which is the whole point', async () => {
    const store = new InMemoryEventStore();
    for (const id of ['in_a', 'in_b', 'in_c']) {
      expect(await store.record(stored(`evt_${id}`, invoice(id)))).toBe(true);
    }

    const events = await store.listForWindow('2025-12-W5');
    expect(events.map((e) => e.invoiceId).sort()).toEqual(['in_a', 'in_b', 'in_c']);
  });

  it('a redelivered event is a no-op, not a second invoice in the batch', async () => {
    const store = new InMemoryEventStore();
    const event = stored('evt_1', invoice('in_a'));

    expect(await store.record(event)).toBe(true);
    expect(await store.record(event), 'redelivery').toBe(false);
    expect(await store.record(event), 'and again').toBe(false);

    expect(await store.listForWindow('2025-12-W5')).toHaveLength(1);
  });

  it('the same invoice under a different event id replaces rather than duplicates', async () => {
    // A history replay or manual resend produces exactly this shape.
    const store = new InMemoryEventStore();
    await store.record(stored('evt_first', invoice('in_a')));

    const resent = stored('evt_second', invoice('in_a'));
    expect(await store.record(resent)).toBe(false);

    const events = await store.listForWindow('2025-12-W5');
    expect(events).toHaveLength(1);
    expect(events[0]!.eventId, 'latest event wins, for traceability').toBe('evt_second');
  });

  it('keeps windows separate so a late event lands where it belongs', async () => {
    const store = new InMemoryEventStore();
    const december = invoice('in_dec', Date.UTC(2025, 11, 30, 12) / 1000);
    const january = invoice('in_jan', Date.UTC(2026, 0, 2, 12) / 1000);

    await store.record(stored('evt_dec', december));
    await store.record(stored('evt_jan', january));

    expect((await store.listForWindow('2025-12-W5')).map((e) => e.invoiceId)).toEqual(['in_dec']);
    expect((await store.listForWindow('2026-01-W1')).map((e) => e.invoiceId)).toEqual(['in_jan']);
  });

  it('returns [] for a window with nothing in it rather than throwing', async () => {
    expect(await new InMemoryEventStore().listForWindow('2026-06-W2')).toEqual([]);
  });

  it('rejects empty keys instead of storing an unaddressable record', async () => {
    const store = new InMemoryEventStore();
    const base = stored('evt_1', invoice('in_a'));

    for (const bad of [
      { ...base, eventId: '' },
      { ...base, invoiceId: '' },
      { ...base, windowId: '' },
    ]) {
      expect(() => store.record(bad)).toThrow(EventStoreError);
    }
  });

  it('hands back invoices intact, ready for the normalizer', async () => {
    const store = new InMemoryEventStore();
    const inv = invoice('in_a');
    await store.record(stored('evt_1', inv));

    const [event] = await store.listForWindow('2025-12-W5');
    expect(event!.invoice).toEqual(inv);
  });
});
