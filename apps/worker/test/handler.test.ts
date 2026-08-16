import { __setSecretCache } from '@stripe-sage/aws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGINAL = { ...process.env };

/** In-memory stand-ins for the two DynamoDB adapters. */
const recorded: unknown[] = [];
let windowEvents: unknown[] = [];
const ledgerCalls: string[] = [];

vi.mock('@stripe-sage/aws', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stripe-sage/aws')>();
  return {
    ...actual,
    DynamoEventStore: class {
      record(event: unknown): Promise<boolean> {
        recorded.push(event);
        return Promise.resolve(true);
      }
      listForWindow(): Promise<unknown[]> {
        return Promise.resolve(windowEvents);
      }
    },
    DynamoPostingLedger: class {
      claim(keys: readonly string[], windowId: string): Promise<unknown> {
        ledgerCalls.push(`claim:${String(keys.length)}:${windowId}`);
        return Promise.resolve({ claimed: [...keys], alreadyPending: [], alreadyPosted: [] });
      }
      markPosted(keys: readonly string[], ref: string): Promise<void> {
        ledgerCalls.push(`markPosted:${String(keys.length)}:${ref}`);
        return Promise.resolve();
      }
      release(keys: readonly string[]): Promise<void> {
        ledgerCalls.push(`release:${String(keys.length)}`);
        return Promise.resolve();
      }
      get(): Promise<undefined> {
        return Promise.resolve(undefined);
      }
    },
  };
});

const { handler } = await import('../src/handler.js');

function invoice(id: string, created = Date.UTC(2025, 11, 30, 12) / 1000) {
  return {
    id,
    customer: `cus_${id}`,
    status: 'open',
    created,
    currency: 'usd',
    lines: {
      data: [
        {
          id: `il_${id}`,
          amount: 95000,
          currency: 'usd',
          discount_amounts: [{ amount: 44500 }],
          price: { id: 'price_1', product: 'prod_1' },
        },
      ],
    },
  };
}

const BASE_CONFIG = {
  EVENT_TABLE_NAME: 'events',
  LEDGER_TABLE_NAME: 'ledger',
  AMOUNT_DERIVATION: 'net',
  INVOICE_STATUS_RULE: 'every',
  ITEM_MAP_JSON: '{"price_1":"PR-007"}',
};

beforeEach(() => {
  recorded.length = 0;
  ledgerCalls.length = 0;
  windowEvents = [];
  __setSecretCache(BASE_CONFIG);
});
afterEach(() => {
  process.env = { ...ORIGINAL };
  __setSecretCache(undefined);
});

describe('worker — recording invoices from the queue', () => {
  it('records each SQS message and posts that invoice immediately', async () => {
    const result = await handler({
      Records: [
        {
          messageId: 'm1',
          body: JSON.stringify({
            mode: 'invoice',
            eventId: 'evt_1',
            invoiceId: 'in_a',
            windowId: '2025-12-W5',
            invoice: invoice('in_a'),
          }),
        },
      ],
    });

    expect(result).toEqual({ batchItemFailures: [] });
    expect(recorded).toHaveLength(1);
    // Dry-run default: claim, then release. Must not wait for mode:batch.
    expect(ledgerCalls).toEqual(['claim:1:2025-12-W5', 'release:1']);
  });

  it('posts an amount-only invoice using DEMO_DEFAULT_ITEM_CODE', async () => {
    __setSecretCache({ ...BASE_CONFIG, ITEM_MAP_JSON: '{}', DEMO_DEFAULT_ITEM_CODE: 'PR-007' });
    const amountOnly = {
      ...invoice('in_bare'),
      lines: { data: [{ id: 'il_bare', amount: 100, currency: 'usd' }] },
    };

    const result = await handler({
      Records: [
        {
          messageId: 'm1',
          body: JSON.stringify({
            mode: 'invoice',
            eventId: 'evt_bare',
            invoiceId: 'in_bare',
            windowId: '2025-12-W5',
            invoice: amountOnly,
          }),
        },
      ],
    });

    expect(result).toEqual({ batchItemFailures: [] });
    expect(ledgerCalls).toEqual(['claim:1:2025-12-W5', 'release:1']);
  });

  it('fails only the bad message, so healthy neighbours are not redelivered', async () => {
    const good = JSON.stringify({
      mode: 'invoice',
      eventId: 'e',
      invoiceId: 'in_a',
      windowId: '2025-12-W5',
      invoice: invoice('in_a'),
    });

    const result = (await handler({
      Records: [
        { messageId: 'm1', body: good },
        { messageId: 'm2', body: 'not json' },
        { messageId: 'm3', body: good },
      ],
    })) as { batchItemFailures: { itemIdentifier: string }[] };

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'm2' }]);
    expect(recorded).toHaveLength(2);
    expect(ledgerCalls.filter((c) => c.startsWith('claim'))).toHaveLength(2);
    expect(ledgerCalls.filter((c) => c.startsWith('release'))).toHaveLength(2);
  });

  it('rejects an unknown mode rather than silently doing nothing', async () => {
    const result = (await handler({
      Records: [{ messageId: 'm1', body: JSON.stringify({ mode: 'nonsense' }) }],
    })) as { batchItemFailures: unknown[] };
    expect(result.batchItemFailures).toHaveLength(1);
  });
});

describe('worker — closing a batch window', () => {
  it('dry run by default: builds the entry, then releases every claim', async () => {
    // Nothing sets DRY_RUN, which must mean "do not post".
    windowEvents = [{ invoice: invoice('in_a') }, { invoice: invoice('in_b') }];

    const outcome = (await handler({ mode: 'batch', windowId: '2025-12-W5' })) as {
      posted: boolean;
      journalLineCount: number;
      claimedLines: number;
    };

    expect(outcome.posted).toBe(false);
    expect(outcome.journalLineCount).toBe(6); // 2 invoices × 3 lines
    expect(outcome.claimedLines).toBe(2);
    expect(ledgerCalls).toEqual(['claim:2:2025-12-W5', 'release:2']);
  });

  it('reports an empty window instead of posting an empty entry', async () => {
    windowEvents = [];
    const outcome = (await handler({ mode: 'batch', windowId: '2025-12-W5' })) as {
      posted: boolean;
      journalLineCount: number;
    };
    expect(outcome).toMatchObject({ posted: false, journalLineCount: 0 });
    expect(ledgerCalls).toEqual([]);
  });

  it('an unmapped item stops the batch — no invented item codes on a journal entry', async () => {
    __setSecretCache({ ...BASE_CONFIG, ITEM_MAP_JSON: '{}' });
    windowEvents = [{ invoice: invoice('in_a') }];

    await expect(handler({ mode: 'batch', windowId: '2025-12-W5' })).rejects.toMatchObject({
      name: 'NormalizeError',
      code: 'NORM_UNMAPPED_ITEM',
    });
    expect(ledgerCalls, 'nothing claimed before normalisation succeeds').toEqual([]);
  });

  it('rejects an invoice from a different window rather than posting it into this one', async () => {
    windowEvents = [{ invoice: invoice('in_jan', Date.UTC(2026, 0, 5, 12) / 1000) }];
    await expect(handler({ mode: 'batch', windowId: '2025-12-W5' })).rejects.toMatchObject({
      code: 'BATCH_OUT_OF_WINDOW',
    });
  });

  it('refuses to start when a required accounting decision is unset', async () => {
    __setSecretCache({ ...BASE_CONFIG, INVOICE_STATUS_RULE: '' });
    windowEvents = [{ invoice: invoice('in_a') }];
    await expect(handler({ mode: 'batch', windowId: '2025-12-W5' })).rejects.toMatchObject({
      name: 'ConfigError',
    });
  });

  it('honours the status rule, so voided invoices drop out under paid-and-open', async () => {
    __setSecretCache({ ...BASE_CONFIG, INVOICE_STATUS_RULE: 'paid-and-open' });
    windowEvents = [
      { invoice: { ...invoice('in_a'), status: 'void' } },
      { invoice: { ...invoice('in_b'), status: 'paid' } },
    ];

    const outcome = (await handler({ mode: 'batch', windowId: '2025-12-W5' })) as {
      claimedLines: number;
    };
    expect(outcome.claimedLines).toBe(1);
  });
});

describe('worker — Sage → Stripe collection', () => {
  it('dry-run by default: builds the Stripe payload and releases the claim', async () => {
    const outcome = (await handler({
      mode: 'sage-to-stripe',
      invoices: [
        {
          id: '36',
          number: 'INV-36',
          customerId: 'cus_demo',
          state: 'posted',
          invoiceDate: '2026-08-13',
          currency: 'usd',
          locationId: '200',
          lines: [{ id: '1', itemCode: 'PR-003', description: 'Online Offer', amount: '500.00' }],
        },
      ],
    })) as { created: number; dryRunCount: number; failed: number; results: { status: string }[] };

    expect(outcome.created).toBe(0);
    expect(outcome.dryRunCount).toBe(1);
    expect(outcome.failed).toBe(0);
    expect(outcome.results[0]?.status).toBe('dry-run');
    expect(ledgerCalls).toEqual(['claim:1:sage-to-stripe', 'release:1']);
  });

  it('records an unmapped Sage customer as a failed item rather than crashing the run', async () => {
    const outcome = (await handler({
      mode: 'sage-to-stripe',
      invoices: [
        {
          id: '1',
          number: 'INV-1',
          customerId: 'C-NOPE',
          state: 'posted',
          invoiceDate: '2026-08-13',
          currency: 'usd',
          lines: [{ id: '1', description: 'x', amount: '1.00' }],
        },
      ],
    })) as { failed: number; results: { code?: string }[] };

    expect(outcome.failed).toBe(1);
    expect(outcome.results[0]?.code).toBe('SAGE_UNMAPPED_CUSTOMER');
    expect(ledgerCalls).toEqual([]);
  });
});
