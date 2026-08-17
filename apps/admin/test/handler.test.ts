import { __setSecretCache } from '@stripe-sage/aws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGINAL = { ...process.env };

const listed: unknown[] = [];
const ledgerRows: unknown[] = [];
const maps: { itemMap?: Record<string, string> } = {};
const enqueued: unknown[] = [];

vi.mock('@stripe-sage/aws', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stripe-sage/aws')>();
  return {
    ...actual,
    OperatorStore: class {
      listEvents(windowId?: string): Promise<unknown[]> {
        const rows = listed as { windowId: string }[];
        if (windowId !== undefined && windowId !== '') {
          return Promise.resolve(rows.filter((row) => row.windowId === windowId));
        }
        return Promise.resolve(listed);
      }
      getEvent(windowId: string, invoiceId: string): Promise<unknown> {
        const rows = listed as { windowId: string; invoiceId: string }[];
        return Promise.resolve(rows.find((row) => row.windowId === windowId && row.invoiceId === invoiceId));
      }
      listLedger(): Promise<unknown[]> {
        return Promise.resolve(ledgerRows);
      }
      getMap(key: string): Promise<Map<string, string> | undefined> {
        if (key === 'itemMap' && maps.itemMap !== undefined) return Promise.resolve(new Map(Object.entries(maps.itemMap)));
        return Promise.resolve(undefined);
      }
      putMap(): Promise<void> {
        return Promise.resolve();
      }
      getSkipped(): Promise<string[]> {
        return Promise.resolve([]);
      }
      getExceptions(): Promise<Record<string, string>> {
        return Promise.resolve({});
      }
      putSkipped(): Promise<void> {
        return Promise.resolve();
      }
    },
    QueuePublisher: class {
      enqueue(message: unknown): Promise<string> {
        enqueued.push(message);
        return Promise.resolve('msg-1');
      }
    },
  };
});

vi.mock('@aws-sdk/client-sqs', () => ({
  SQSClient: class {
    send(): Promise<{ Attributes: Record<string, string> }> {
      return Promise.resolve({ Attributes: { ApproximateNumberOfMessages: '0', ApproximateNumberOfMessagesNotVisible: '0' } });
    }
  },
  GetQueueAttributesCommand: class {},
}));

const { handler } = await import('../src/handler.js');

const TOKEN = 'dashboard-secret-token';

function auth(path: string, method = 'GET', body?: unknown, query?: Record<string, string>) {
  return handler({
    rawPath: path,
    requestContext: { http: { method, path } },
    headers: { authorization: `Bearer ${TOKEN}` },
    queryStringParameters: query,
    body: body === undefined ? null : JSON.stringify(body),
  });
}

beforeEach(() => {
  listed.length = 0;
  ledgerRows.length = 0;
  enqueued.length = 0;
  maps.itemMap = undefined;
  __setSecretCache({
    DASHBOARD_TOKEN: TOKEN,
    EVENT_TABLE_NAME: 'events',
    LEDGER_TABLE_NAME: 'ledger',
    CONFIG_TABLE_NAME: 'config',
    ITEM_MAP_JSON: '{"prod_a":"PR-007"}',
    CUSTOMER_MAP_JSON: '{}',
    AMOUNT_DERIVATION: 'net',
    INVOICE_STATUS_RULE: 'paid-and-open',
    TENANT_JOURNAL: 'GL-AR',
    TENANT_AR_ACCOUNT: '11001',
    TENANT_DEFERRED_REVENUE_ACCOUNT: '23000',
    TENANT_LOCATION_ID: '200',
  });
  process.env['SQS_QUEUE_URL'] = 'https://sqs.local/q';
  process.env['AMOUNT_DERIVATION'] = 'net';
  process.env['INVOICE_STATUS_RULE'] = 'paid-and-open';
});

afterEach(() => {
  process.env = { ...ORIGINAL };
  __setSecretCache(undefined);
});

describe('admin dashboard API', () => {
  it('rejects a missing token', async () => {
    const result = await handler({
      rawPath: '/admin/session',
      requestContext: { http: { method: 'GET', path: '/admin/session' } },
      headers: {},
    });
    expect(result.statusCode).toBe(401);
  });

  it('accepts the dashboard token', async () => {
    const result = await auth('/admin/session');
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toMatchObject({ ok: true, role: 'admin' });
  });

  it('returns overview counts from the event store', async () => {
    listed.push({
      windowId: '2026-08-W3',
      invoiceId: 'in_a',
      eventId: 'evt_a',
      invoice: { id: 'in_a', customer: 'cus_a', created: 1, currency: 'usd', lines: { data: [] } },
    });
    const result = await auth('/admin/overview');
    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body) as { eventCount: number; tenant: { journal: string } };
    expect(body.eventCount).toBe(1);
    expect(body.tenant.journal).toBe('GL-AR');
  });

  it('marks charge.failed event rows as exceptions', async () => {
    listed.push({
      windowId: 'stripe:charge.failed',
      invoiceId: 'ch_1',
      eventId: 'evt_fail',
      receivedAt: '2026-08-16T15:41:56.000Z',
      invoice: { id: 'ch_1', invoice: 'in_a', stripe_event_type: 'charge.failed' },
    });
    const result = await auth('/admin/events');
    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body) as { events: { exception?: string; invoiceId: string }[] };
    expect(body.events[0]).toMatchObject({ invoiceId: 'ch_1', exception: 'charge_failed' });
  });

  it('queues an invoice replay only when the event exists', async () => {
    const missing = await auth('/admin/replay', 'POST', {
      kind: 'invoice',
      windowId: '2026-08-W3',
      invoiceId: 'in_missing',
    });
    expect(missing.statusCode).toBe(404);
    expect(enqueued).toEqual([]);
  });

  it('queues a sage-to-stripe replay by invoice key', async () => {
    const result = await auth('/admin/replay', 'POST', { kind: 'sage-to-stripe', sageInvoiceKey: '66' });
    expect(result.statusCode).toBe(202);
    expect(enqueued).toEqual([expect.objectContaining({ mode: 'sage-to-stripe', sageInvoiceKey: '66' })]);
  });

  it('queues a bank-payout run and a Mercury deposit seed', async () => {
    const bank = await auth('/admin/replay', 'POST', { kind: 'bank-payout', windowId: '2026-08-W3' });
    expect(bank.statusCode).toBe(202);
    const deposit = await auth('/admin/replay', 'POST', {
      kind: 'mercury-deposit',
      depositId: 'dep_1',
      amountCents: 100,
      postedDate: '2026-08-16',
      counterparty: 'STRIPE',
    });
    expect(deposit.statusCode).toBe(202);
    expect(enqueued).toEqual([
      expect.objectContaining({ mode: 'bank-payout', windowId: '2026-08-W3' }),
      expect.objectContaining({ mode: 'mercury-deposit', depositId: 'dep_1', amountCents: 100 }),
    ]);
  });

  it('queues activity and balance-control by window', async () => {
    const activity = await auth('/admin/replay', 'POST', { kind: 'activity', windowId: '2026-08-W3' });
    expect(activity.statusCode).toBe(202);
    const balance = await auth('/admin/replay', 'POST', { kind: 'balance-control', windowId: '2026-08-W3' });
    expect(balance.statusCode).toBe(202);
    expect(enqueued).toEqual([
      expect.objectContaining({ mode: 'activity', windowId: '2026-08-W3' }),
      expect.objectContaining({ mode: 'balance-control', windowId: '2026-08-W3' }),
    ]);
  });

  it('redirects / to the dashboard', async () => {
    const result = await handler({ rawPath: '/', requestContext: { http: { method: 'GET', path: '/' } } });
    expect(result.statusCode).toBe(302);
    expect(result.headers['Location']).toBe('/dashboard/');
  });

  it('previews a GL-AR journal on invoice event detail', async () => {
    listed.push({
      windowId: '2026-08-W3',
      invoiceId: 'in_a',
      eventId: 'evt_a',
      invoice: {
        id: 'in_a',
        customer: 'cus_a',
        created: 1_786_492_800,
        currency: 'usd',
        status: 'open',
        lines: {
          data: [{ id: 'il_1', amount: 1000, currency: 'usd', price: { id: 'prod_a', product: 'prod_x' } }],
        },
      },
    });
    const result = await auth('/admin/events/2026-08-W3/in_a');
    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body) as {
      jePreview: { ok: boolean; skipped: boolean; lines: { accountNo: string; debitCents: number | null }[] };
    };
    expect(body.jePreview.ok).toBe(true);
    expect(body.jePreview.skipped).toBe(false);
    expect(body.jePreview.lines.some((line) => line.accountNo === '11001' && line.debitCents === 1000)).toBe(true);
  });

  it('matches payouts to deposits and flags pending_match', async () => {
    listed.push(
      {
        windowId: 'stripe:payout.paid',
        invoiceId: 'po_1',
        eventId: 'evt_po',
        invoice: { id: 'po_1', amount: 100, arrival_date: 1_786_492_800 },
      },
      {
        windowId: 'mercury:deposits',
        invoiceId: 'dep_1',
        eventId: 'evt_dep',
        invoice: { id: 'dep_1', amountCents: 100, postedDate: '2026-08-12', counterparty: 'STRIPE INC' },
      },
      {
        windowId: 'stripe:payout.paid',
        invoiceId: 'po_unmatched',
        eventId: 'evt_po2',
        invoice: { id: 'po_unmatched', amount: 67, arrival_date: 1_786_492_800 },
      },
    );
    const result = await auth('/admin/payout-matches', 'GET', undefined, { windowId: '2026-08-W3' });
    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body) as {
      counterpartyNeedle: string;
      matched: { payoutId: string; depositId: string }[];
      pendingMatch: { payoutId: string }[];
      payouts: { payoutId: string; status: string }[];
    };
    expect(body.counterpartyNeedle).toBe('STRIPE');
    expect(body.matched).toEqual([expect.objectContaining({ payoutId: 'po_1', depositId: 'dep_1' })]);
    expect(body.pendingMatch.map((row) => row.payoutId)).toEqual(['po_unmatched']);
    expect(body.payouts.find((row) => row.payoutId === 'po_unmatched')?.status).toBe('pending_match');
  });

  it('summarises reconciliation ledger counts for a window', async () => {
    listed.push({
      windowId: '2026-08-W3',
      invoiceId: 'in_a',
      eventId: 'evt_a',
      invoice: { id: 'in_a', customer: 'cus_a', created: 1, currency: 'usd', lines: { data: [] } },
    });
    ledgerRows.push(
      { postingKey: 'GL-AR#in_a#il_1', state: 'posted', windowId: '2026-08-W3' },
      { postingKey: 'SAGE-CASH#in_b#apply', state: 'posted', windowId: 'sage-cash' },
    );
    const result = await auth('/admin/reconciliation', 'GET', undefined, { windowId: '2026-08-W3' });
    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body) as {
      ledger: { glAr: { posted: number }; sageCash: { posted: number } };
      events: { invoices: number };
    };
    expect(body.events.invoices).toBe(1);
    expect(body.ledger.glAr.posted).toBe(1);
    expect(body.ledger.sageCash.posted).toBe(1);
  });

  it('queues a mercury-ingest replay', async () => {
    const result = await auth('/admin/replay', 'POST', { kind: 'mercury-ingest', startDate: '2026-08-01' });
    expect(result.statusCode).toBe(202);
    expect(enqueued).toEqual([expect.objectContaining({ mode: 'mercury-ingest', startDate: '2026-08-01' })]);
  });
});
