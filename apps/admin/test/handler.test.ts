import { __setSecretCache } from '@stripe-sage/aws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGINAL = { ...process.env };

const listed: unknown[] = [];
const maps: { itemMap?: Record<string, string> } = {};
const enqueued: unknown[] = [];

vi.mock('@stripe-sage/aws', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stripe-sage/aws')>();
  return {
    ...actual,
    OperatorStore: class {
      listEvents(): Promise<unknown[]> {
        return Promise.resolve(listed);
      }
      getEvent(): Promise<undefined> {
        return Promise.resolve(undefined);
      }
      listLedger(): Promise<unknown[]> {
        return Promise.resolve([]);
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

function auth(path: string, method = 'GET', body?: unknown) {
  return handler({
    rawPath: path,
    requestContext: { http: { method, path } },
    headers: { authorization: `Bearer ${TOKEN}` },
    body: body === undefined ? null : JSON.stringify(body),
  });
}

beforeEach(() => {
  listed.length = 0;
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

  it('redirects / to the dashboard', async () => {
    const result = await handler({ rawPath: '/', requestContext: { http: { method: 'GET', path: '/' } } });
    expect(result.statusCode).toBe(302);
    expect(result.headers['Location']).toBe('/dashboard/');
  });
});
