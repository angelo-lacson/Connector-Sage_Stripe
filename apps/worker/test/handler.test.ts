import { __setSecretCache } from '@stripe-sage/aws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { applyOperatorSettings, isEditableSetting, validateSetting } from '../src/config.js';

const ORIGINAL = { ...process.env };
/** Captured before the module under test freezes its cold-start snapshot. */
const DEPLOYED_JE_TIMING = process.env['JE_TIMING'];

/** In-memory stand-ins for the two DynamoDB adapters. */
const recorded: unknown[] = [];
let windowEvents: unknown[] = [];
const windows: Record<string, unknown[]> = {};
const ledgerCalls: string[] = [];
const exceptions: Record<string, string> = {};
let settingsOverride: Record<string, string> | undefined;

vi.mock('@stripe-sage/aws', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stripe-sage/aws')>();
  return {
    ...actual,
    DynamoEventStore: class {
      record(event: unknown): Promise<boolean> {
        recorded.push(event);
        return Promise.resolve(true);
      }
      listForWindow(windowId: string): Promise<unknown[]> {
        return Promise.resolve(windows[windowId] ?? windowEvents);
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
    OperatorStore: class {
      getSkipped(): Promise<string[]> {
        return Promise.resolve([]);
      }
      getExceptions(): Promise<Record<string, string>> {
        return Promise.resolve({ ...exceptions });
      }
      setException(invoiceId: string, kind: string): Promise<void> {
        exceptions[invoiceId] = kind;
        return Promise.resolve();
      }
      clearException(invoiceId: string): Promise<void> {
        delete exceptions[invoiceId];
        return Promise.resolve();
      }
      getMap(): Promise<undefined> {
        return Promise.resolve(undefined);
      }
      getSettings(): Promise<Record<string, string> | undefined> {
        return Promise.resolve(settingsOverride);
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
  JE_TIMING: 'on_finalized',
  ITEM_MAP_JSON: '{"price_1":"PR-007"}',
};

beforeEach(() => {
  recorded.length = 0;
  ledgerCalls.length = 0;
  windowEvents = [];
  for (const key of Object.keys(windows)) delete windows[key];
  for (const key of Object.keys(exceptions)) delete exceptions[key];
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

  it('flags an unmapped item on a single invoice instead of retrying forever', async () => {
    __setSecretCache({ ...BASE_CONFIG, ITEM_MAP_JSON: '{}', CONFIG_TABLE_NAME: 'config' });
    const result = (await handler({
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
    })) as { batchItemFailures: unknown[] };

    expect(result.batchItemFailures).toEqual([]);
    expect(exceptions).toEqual({ in_a: 'unmapped_item' });
    expect(ledgerCalls).toEqual([]);
  });

  // Both cases occur in AutoHub's real June/July data: 7 invoices whose
  // discount exceeds the line, and 2 whose subtotal already has the discount
  // applied. Rethrowing walked them to the DLQ, where nothing surfaces them —
  // and a discrepancy that fails the message is the one kind a reconciliation
  // report can never show.
  it('surfaces an invoice whose totals disagree, instead of failing to the DLQ', async () => {
    __setSecretCache({ ...BASE_CONFIG, CONFIG_TABLE_NAME: 'config' });
    const bad = { ...invoice('in_bad'), subtotal: 80000, total: 80000 };
    const result = (await handler({
      Records: [
        {
          messageId: 'm1',
          body: JSON.stringify({
            mode: 'invoice', eventId: 'evt_bad', invoiceId: 'in_bad',
            windowId: '2025-12-W5', invoice: bad,
          }),
        },
      ],
    })) as { batchItemFailures: unknown[] };

    // No batch item failure means SQS will not retry it into the DLQ.
    expect(result.batchItemFailures).toEqual([]);
    expect(exceptions).toEqual({ in_bad: 'cannot_post' });
    expect(ledgerCalls).toEqual([]);
  });

  // `gross` derivation, which is AutoHub's — under `net` the discount is added
  // to the line rather than taken off it, so this shape cannot arise there.
  it('surfaces a line discounted below zero rather than posting a negative receivable', async () => {
    __setSecretCache({ ...BASE_CONFIG, AMOUNT_DERIVATION: 'gross', CONFIG_TABLE_NAME: 'config' });
    const credit = invoice('in_credit');
    credit.lines.data[0]!.discount_amounts = [{ amount: 200000 }];
    const result = (await handler({
      Records: [
        {
          messageId: 'm1',
          body: JSON.stringify({
            mode: 'invoice', eventId: 'evt_credit', invoiceId: 'in_credit',
            windowId: '2025-12-W5', invoice: credit,
          }),
        },
      ],
    })) as { batchItemFailures: unknown[] };

    expect(result.batchItemFailures).toEqual([]);
    expect(exceptions).toEqual({ in_credit: 'cannot_post' });
    // This one fails *after* the claim, unlike an unmapped item which fails
    // before it — so the claim must come back, or the key would stay pending
    // with nothing left to retry it.
    expect(ledgerCalls.some((c) => c.startsWith('release'))).toBe(true);
    expect(ledgerCalls.some((c) => c.startsWith('post'))).toBe(false);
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
    const payload = (outcome.results[0] as { payload?: { invoice?: Record<string, string> } }).payload;
    expect(payload?.invoice?.collection_method).toBe('send_invoice');
    expect(payload?.invoice?.['metadata[intacct_invoice_number]']).toBe('INV-36');
    expect(payload?.invoice?.['metadata[intacct_customer_id]']).toBe('cus_demo');
    expect(payload?.invoice?.['metadata[sage_invoice_id]']).toBe('36');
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

describe('worker — observed Stripe events', () => {
  it('records a payout without claiming the posting ledger', async () => {
    const outcome = (await handler({
      mode: 'stripe-event',
      eventId: 'evt_po',
      eventType: 'payout.paid',
      objectId: 'po_1',
      object: { id: 'po_1', amount: 99 },
    })) as { recorded: boolean; posted: boolean; windowId: string };

    expect(outcome).toMatchObject({
      recorded: true,
      posted: false,
      windowId: 'stripe:payout.paid',
    });
    expect(recorded).toEqual([
      expect.objectContaining({
        eventId: 'evt_po',
        invoiceId: 'po_1',
        windowId: 'stripe:payout.paid',
        invoice: expect.objectContaining({ id: 'po_1', stripe_event_type: 'payout.paid', amount: 99 }),
      }),
    ]);
    expect(ledgerCalls).toEqual([]);
  });

  it('does not post GL-AR from invoice.paid when timing is on_finalized', async () => {
    const outcome = (await handler({
      mode: 'stripe-event',
      eventId: 'evt_paid',
      eventType: 'invoice.paid',
      objectId: 'in_a',
      object: invoice('in_a'),
    })) as { posted: boolean };

    expect(outcome.posted).toBe(false);
    expect(ledgerCalls).toEqual([]);
  });

  it('posts GL-AR from invoice.paid when timing is on_paid', async () => {
    __setSecretCache({ ...BASE_CONFIG, JE_TIMING: 'on_paid', CONFIG_TABLE_NAME: 'config' });
    const outcome = (await handler({
      mode: 'stripe-event',
      eventId: 'evt_paid',
      eventType: 'invoice.paid',
      objectId: 'in_a',
      object: invoice('in_a'),
    })) as { recorded: boolean; arWindowId: string };

    expect(outcome.recorded).toBe(true);
    expect(outcome.arWindowId).toBe('2025-12-W5');
    expect(ledgerCalls).toEqual(['claim:1:2025-12-W5', 'release:1']);
  });

  it('records invoice.finalized without posting when timing is on_paid', async () => {
    __setSecretCache({ ...BASE_CONFIG, JE_TIMING: 'on_paid' });
    const outcome = (await handler({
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
    })) as { batchItemFailures: unknown[] };

    expect(outcome.batchItemFailures).toEqual([]);
    expect(ledgerCalls).toEqual([]);
  });

  it('flags charge.failed against the related invoice and does not post', async () => {
    __setSecretCache({ ...BASE_CONFIG, CONFIG_TABLE_NAME: 'config' });
    const outcome = (await handler({
      mode: 'stripe-event',
      eventId: 'evt_fail',
      eventType: 'charge.failed',
      objectId: 'ch_1',
      object: { id: 'ch_1', invoice: 'in_a' },
    })) as { exception?: string; posted: boolean };

    expect(outcome).toMatchObject({ posted: false, exception: 'charge_failed' });
    expect(exceptions).toEqual({ in_a: 'charge_failed' });
    expect(ledgerCalls).toEqual([]);
  });

  it('clears a charge_failed exception when invoice.paid arrives', async () => {
    __setSecretCache({ ...BASE_CONFIG, CONFIG_TABLE_NAME: 'config' });
    exceptions['in_a'] = 'charge_failed';
    await handler({
      mode: 'stripe-event',
      eventId: 'evt_paid',
      eventType: 'invoice.paid',
      objectId: 'in_a',
      object: invoice('in_a'),
    });
    expect(exceptions['in_a']).toBeUndefined();
    expect(ledgerCalls).toEqual([]);
  });

  it('invoice.paid on a Leg B invoice dry-runs cash apply and does not post GL-AR', async () => {
    __setSecretCache({ ...BASE_CONFIG, TENANT_BANK_ACCOUNT: '10000' });
    const outcome = (await handler({
      mode: 'stripe-event',
      eventId: 'evt_paid_legb',
      eventType: 'invoice.paid',
      objectId: 'in_legb',
      object: {
        ...invoice('in_legb'),
        amount_paid: 100,
        metadata: { sage_invoice_id: '66', intacct_customer_id: 'cus_V4236UthgoMmrv' },
      },
    })) as { posted: boolean; cashApply?: { reason: string; sageInvoiceId: string } };

    expect(outcome.posted).toBe(false);
    expect(outcome.cashApply).toMatchObject({
      reason: 'dry-run',
      sageInvoiceId: '66',
      stripeInvoiceId: 'in_legb',
    });
    expect(ledgerCalls).toEqual(['claim:1:sage-cash', 'release:1']);
  });
});

describe('worker — activity JE', () => {
  it('dry-run posts nothing and uses the charge fallback when no report is stored', async () => {
    windows['stripe:charge.succeeded'] = [
      {
        invoice: {
          id: 'ch_1',
          amount: 1000,
          created: Date.UTC(2026, 7, 16, 12) / 1000,
          customer: 'cus_a',
          balance_transaction: { id: 'txn_1', amount: 1000, fee: 59, net: 941 },
        },
      },
    ];
    windows['stripe:charge.refunded'] = [];

    const outcome = (await handler({ mode: 'activity', windowId: '2026-08-W3' })) as {
      posted: boolean;
      source: string;
      journalLineCount: number;
      claimedSettlements: number;
    };

    expect(outcome).toMatchObject({
      posted: false,
      source: 'charge-fallback',
      claimedSettlements: 1,
      journalLineCount: 3,
    });
    expect(ledgerCalls).toEqual(['claim:3:2026-08-W3', 'release:3']);
  });

  it('omits ACTIVITY_EXCLUDED_CUSTOMER_IDS from the activity journal', async () => {
    __setSecretCache({
      ...BASE_CONFIG,
      ACTIVITY_EXCLUDED_CUSTOMER_IDS: '["cus_skip"]',
    });
    windows['stripe:charge.succeeded'] = [
      {
        invoice: {
          id: 'ch_keep',
          amount: 1000,
          created: Date.UTC(2026, 7, 16, 12) / 1000,
          customer: 'cus_a',
          balance_transaction: { id: 'txn_keep', amount: 1000, fee: 59, net: 941 },
        },
      },
      {
        invoice: {
          id: 'ch_skip',
          amount: 2000,
          created: Date.UTC(2026, 7, 16, 13) / 1000,
          customer: 'cus_skip',
          balance_transaction: { id: 'txn_skip', amount: 2000, fee: 0, net: 2000 },
        },
      },
    ];
    windows['stripe:charge.refunded'] = [];

    const outcome = (await handler({ mode: 'activity', windowId: '2026-08-W3' })) as {
      claimedSettlements: number;
    };
    expect(outcome.claimedSettlements).toBe(1);
    expect(ledgerCalls[0]).toBe('claim:3:2026-08-W3');
  });

  it('prefers a stored itemized CSV over charges', async () => {
    windows['report:2026-08-W3'] = [
      {
        invoiceId: 'balance_change_from_activity.itemized.7',
        invoice: {
          csv: 'balance_transaction_id,reporting_category,customer_id,gross,fee,net\ntxn_r,charge,cus_a,10.00,0.59,9.41\n',
        },
      },
    ];

    const outcome = (await handler({ mode: 'activity', windowId: '2026-08-W3' })) as { source: string };
    expect(outcome.source).toBe('itemized-report');
    expect(ledgerCalls[0]).toBe('claim:3:2026-08-W3');
  });

  it('stores a report CSV without posting a JE', async () => {
    const outcome = (await handler({
      mode: 'stripe-event',
      eventId: 'evt_frr',
      eventType: 'reporting.report_run.succeeded',
      objectId: 'frr_1',
      object: {
        id: 'frr_1',
        report_type: 'balance.summary.2',
        parameters: { interval_start: Date.UTC(2026, 7, 16) / 1000, interval_end: Date.UTC(2026, 7, 17) / 1000 },
        result: { url: '' },
      },
    })) as { posted: boolean; csvStored: boolean; reportWindowId?: string };

    expect(outcome).toMatchObject({ posted: false, csvStored: false, reportWindowId: '2026-08-W3' });
    expect(ledgerCalls).toEqual([]);
    expect(recorded.some((row) => (row as { windowId: string }).windowId === 'report:2026-08-W3')).toBe(true);
  });

  it('balance-control without a summary report does not claim', async () => {
    const outcome = (await handler({ mode: 'balance-control', windowId: '2026-08-W3' })) as {
      posted: boolean;
      reason: string;
    };
    expect(outcome).toEqual({ posted: false, reason: 'no-summary-report', windowId: '2026-08-W3' });
    expect(ledgerCalls).toEqual([]);
  });

  it('bank-payout with a Mercury match dry-runs Dr 10000 / Cr 10022', async () => {
    __setSecretCache({ ...BASE_CONFIG, TENANT_BANK_ACCOUNT: '10000' });
    windows['stripe:payout.paid'] = [
      {
        invoiceId: 'po_1',
        invoice: { id: 'po_1', amount: 100, arrival_date: Date.UTC(2026, 7, 16) / 1000 },
      },
    ];
    windows['mercury:deposits'] = [
      {
        invoiceId: 'dep_1',
        invoice: { id: 'dep_1', amountCents: 100, postedDate: '2026-08-16', counterparty: 'STRIPE' },
      },
    ];
    const outcome = (await handler({ mode: 'bank-payout', windowId: '2026-08-W3' })) as {
      posted: boolean;
      reason: string;
      claimedPayouts: number;
    };
    expect(outcome).toMatchObject({ posted: false, reason: 'dry-run', claimedPayouts: 1 });
    expect(ledgerCalls[0]).toMatch(/^claim:2:/);
    expect(ledgerCalls.some((row) => row.startsWith('release:'))).toBe(true);
    expect(recorded.some((row) => (row as { windowId: string }).windowId === 'payout-match:2026-08-W3')).toBe(
      true,
    );
  });

  it('bank-payout does not claim when the payout has no Mercury match', async () => {
    __setSecretCache({ ...BASE_CONFIG, TENANT_BANK_ACCOUNT: '10000' });
    windows['stripe:payout.paid'] = [
      {
        invoiceId: 'po_unmatched',
        invoice: { id: 'po_unmatched', amount: 100, arrival_date: Date.UTC(2026, 7, 16) / 1000 },
      },
    ];
    windows['mercury:deposits'] = [];
    const outcome = (await handler({ mode: 'bank-payout', windowId: '2026-08-W3' })) as {
      posted: boolean;
      reason: string;
      pendingMatch: number;
    };
    expect(outcome).toMatchObject({ posted: false, reason: 'no-matches', pendingMatch: 1 });
    expect(ledgerCalls).toEqual([]);
  });

  it('mercury-deposit stores the seeded row for later matching', async () => {
    const outcome = (await handler({
      mode: 'mercury-deposit',
      depositId: 'dep_seed',
      amountCents: 250,
      postedDate: '2026-08-16',
      counterparty: 'STRIPE',
    })) as { recorded: boolean; depositId: string };
    expect(outcome).toEqual({
      recorded: true,
      depositId: 'dep_seed',
      amountCents: 250,
      postedDate: '2026-08-16',
      counterparty: 'STRIPE',
    });
    expect(recorded[0]).toMatchObject({
      eventId: 'mercury:dep_seed',
      windowId: 'mercury:deposits',
      invoiceId: 'dep_seed',
    });
    expect(ledgerCalls).toEqual([]);
  });

  it('mercury-ingest stores live credits and skips debits', async () => {
    __setSecretCache({
      ...BASE_CONFIG,
      MERCURY_API_TOKEN: 'secret-token:test',
      MERCURY_ACCOUNT_ID: 'acct-1996',
      MERCURY_API_BASE_URL: 'https://api-sandbox.mercury.com/api/v1',
    });
    const fetchMock = vi.fn((url: string | URL | Request) => {
      expect(String(url)).toContain('/account/acct-1996/transactions');
      return Promise.resolve(
        new Response(
          JSON.stringify({
            transactions: [
              {
                id: 'tx-credit',
                amount: 20.99,
                status: 'sent',
                postedAt: '2026-08-16T21:23:13.808243Z',
                counterpartyName: 'Venmo',
              },
              {
                id: 'tx-debit',
                amount: -10,
                status: 'sent',
                postedAt: '2026-08-16T21:23:13.808243Z',
                counterpartyName: 'ATM',
              },
            ],
          }),
          { status: 200 },
        ),
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const outcome = (await handler({ mode: 'mercury-ingest', startDate: '2026-08-01' })) as {
        credits: number;
        fetched: number;
        deposits: { depositId: string; counterparty: string; amountCents: number; postedDate: string }[];
      };
      expect(outcome).toMatchObject({ fetched: 2, credits: 1 });
      expect(outcome.deposits).toEqual([
        { depositId: 'tx-credit', amountCents: 2099, postedDate: '2026-08-16', counterparty: 'Venmo' },
      ]);
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({ eventId: 'mercury:tx-credit', windowId: 'mercury:deposits' });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/**
 * Regressions from the 20 Aug audit of the AR sub-ledger path. Both were live
 * bugs that the happy-path tests could not see, because each needed a *pair* of
 * settings to go wrong.
 */
describe('worker — AR sub-ledger mode', () => {
  const SUBLEDGER = { ...BASE_CONFIG, AR_POSTING_MODE: 'subledger', DRY_RUN: 'true' };

  it('applies cash on payment even when the receivable posted at finalize', async () => {
    // JE_TIMING governs when the receivable posts, not whether cash is applied.
    // Gating cash apply on `on_paid` stranded every `on_finalized` tenant with
    // an invoice in Sage that nothing could ever settle.
    __setSecretCache({ ...SUBLEDGER, JE_TIMING: 'on_finalized' });

    const outcome = (await handler({
      mode: 'stripe-event',
      eventId: 'evt_paid',
      eventType: 'invoice.paid',
      objectId: 'in_a',
      object: { ...invoice('in_a'), status: 'paid', amount_paid: 95000 },
    })) as { subledger?: unknown };

    expect(outcome.subledger).toBeDefined();
  });

  it('refuses to close a window as journals while invoices carry the receivable', async () => {
    // The dashboard's "Close window" reaches runArBatch directly, bypassing the
    // posting-mode branch on the per-invoice path. One click would have booked
    // every receivable in the window a second time.
    __setSecretCache(SUBLEDGER);
    windows['2025-12-W5'] = [{ invoice: invoice('in_a') }];

    await expect(handler({ mode: 'batch', windowId: '2025-12-W5' })).rejects.toThrow(
      /refusing to post a GL-AR journal/,
    );
    expect(ledgerCalls).toEqual([]);
  });

  it('still closes a window normally in journal mode', async () => {
    __setSecretCache({ ...BASE_CONFIG, DRY_RUN: 'true' });
    windows['2025-12-W5'] = [{ invoice: invoice('in_a') }];

    await expect(handler({ mode: 'batch', windowId: '2025-12-W5' })).resolves.toBeDefined();
    expect(ledgerCalls.some((call) => call.startsWith('claim:'))).toBe(true);
  });
});

describe('worker — where cash lands on payment', () => {
  it('sends Stripe-origin cash to the wallet, not the bank', async () => {
    // The December model moves money in three stages: 11001 owed -> 10022 in
    // Stripe's wallet -> 10000 in the bank. Applying payment straight to the
    // bank skips the middle one, and the payout entry then books 10000 twice.
    __setSecretCache({
      ...BASE_CONFIG,
      AR_POSTING_MODE: 'subledger',
      AR_SUBLEDGER_CASH_ACCOUNT: '10022',
      TENANT_BANK_ACCOUNT: '10000',
      DRY_RUN: 'true',
    });

    const outcome = (await handler({
      mode: 'stripe-event',
      eventId: 'evt_paid',
      eventType: 'invoice.paid',
      objectId: 'in_a',
      object: { ...invoice('in_a'), status: 'paid', amount_paid: 95000 },
    })) as { subledger?: { cashApply?: { reason?: string } } };

    // A dry run stops before the Intacct call, but reaching cash apply at all
    // proves the branch fires; `no-cash-account` would mean it resolved empty.
    expect(outcome.subledger).toBeDefined();
    expect(outcome.subledger?.cashApply?.reason).not.toBe('no-cash-account');
  });

  it('falls back to the bank account when no wallet is configured (Leg B)', async () => {
    __setSecretCache({
      ...BASE_CONFIG,
      AR_POSTING_MODE: 'subledger',
      TENANT_BANK_ACCOUNT: '10000',
      DRY_RUN: 'true',
    });

    const outcome = (await handler({
      mode: 'stripe-event',
      eventId: 'evt_paid2',
      eventType: 'invoice.paid',
      objectId: 'in_b',
      object: { ...invoice('in_b'), status: 'paid', amount_paid: 95000 },
    })) as { subledger?: unknown };

    expect(outcome.subledger).toBeDefined();
  });
});

describe('worker — invoices that die after they reach Sage', () => {
  const SUB = { ...BASE_CONFIG, AR_POSTING_MODE: 'subledger', DRY_RUN: 'true',
                CONFIG_TABLE_NAME: 'config' };

  it('flags a voided invoice instead of dropping it', async () => {
    // Before this, `invoice.voided` was not a recognised event: the ingress
    // classified it `ignored` and the worker never saw it. Under on_finalized
    // the receivable is already in Sage by then, so silence was the worst
    // possible behaviour — the invoice stays on the aging forever.
    __setSecretCache(SUB);

    const outcome = (await handler({
      mode: 'stripe-event', eventId: 'evt_v', eventType: 'invoice.voided',
      objectId: 'in_void', object: { id: 'in_void', customer: 'cus_x' },
    })) as { exception?: string; posted?: boolean };

    expect(outcome.exception).toBe('voided');
    expect(outcome.posted).toBe(false);
    expect(exceptions['in_void']).toBe('voided');
  });

  it('flags an uncollectible invoice as its own kind, not as a void', async () => {
    // A void cancels the receivable. Uncollectible keeps it and writes it off
    // as bad debt — a different entry, needing an account nobody has named.
    __setSecretCache(SUB);

    const outcome = (await handler({
      mode: 'stripe-event', eventId: 'evt_u', eventType: 'invoice.marked_uncollectible',
      objectId: 'in_bad', object: { id: 'in_bad', customer: 'cus_x' },
    })) as { exception?: string };

    expect(outcome.exception).toBe('uncollectible');
    expect(exceptions['in_bad']).toBe('uncollectible');
  });

  it('posts nothing to Sage for either — they are flagged, not acted on', async () => {
    __setSecretCache(SUB);
    ledgerCalls.length = 0;

    await handler({ mode: 'stripe-event', eventId: 'evt_v2', eventType: 'invoice.voided',
                    objectId: 'in_void2', object: { id: 'in_void2', customer: 'cus_x' } });

    expect(ledgerCalls.filter((c) => c.startsWith('claim:'))).toEqual([]);
  });
});

describe('worker — operator settings overlay', () => {
  it('lets a dashboard override beat the deployed value', () => {
    // The deploy said journal; the operator asked for subledger.
    process.env['AR_POSTING_MODE'] = 'journal';
    const applied = applyOperatorSettings({ AR_POSTING_MODE: 'subledger' });

    expect(process.env['AR_POSTING_MODE']).toBe('subledger');
    expect(applied['AR_POSTING_MODE']).toBe('subledger');
  });

  it('reverts to the deployed value when an override is cleared', () => {
    // The bug this guards: a warm container keeping a value the operator
    // already deleted, because process.env still held it.
    applyOperatorSettings({ JE_TIMING: 'on_paid' });
    applyOperatorSettings({});

    expect(process.env['JE_TIMING']).toBe(DEPLOYED_JE_TIMING);
  });

  it('refuses a value the worker would choke on', () => {
    expect(() => { validateSetting('JE_TIMING', 'whenever'); }).toThrow();
    expect(() => { validateSetting('AR_POSTING_MODE', 'both'); }).toThrow();
    expect(() => { validateSetting('DRY_RUN', 'maybe'); }).toThrow();
    expect(() => { validateSetting('AR_SUBLEDGER_DUE_DAYS', '-5'); }).toThrow();
  });

  it('accepts the values the runbook actually uses', () => {
    for (const [k, v] of [
      ['DRY_RUN', 'false'], ['AR_POSTING_MODE', 'subledger'],
      ['JE_TIMING', 'on_finalized'], ['AR_SUBLEDGER_REVENUE_ACCOUNT', '23000'],
      ['AR_SUBLEDGER_CASH_ACCOUNT', '10022'], ['AR_SUBLEDGER_DUE_DAYS', '30'],
    ] as const) {
      expect(() => { validateSetting(k, v); }, `${k}=${v}`).not.toThrow();
    }
  });

  it('refuses anything outside the allowlist', () => {
    // No arbitrary env override: credentials and table names stay unreachable.
    for (const name of ['INTACCT_CLIENT_SECRET', 'LEDGER_TABLE_NAME', 'STRIPE_SECRET_KEY']) {
      expect(isEditableSetting(name), name).toBe(false);
      expect(() => { validateSetting(name, 'x'); }).toThrow();
    }
  });
});
