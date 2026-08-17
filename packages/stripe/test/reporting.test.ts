import { describe, expect, it } from 'vitest';

import { ITEMIZED_REPORT_TYPE, StripeHttpError, StripeReportingClient, STRIPE_API_VERSION } from '../src/index.js';

function fakeFetch(handler: (url: string, init: RequestInit) => { status: number; body: unknown } | { status: number; text: string }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = ((url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const result = handler(String(url), init ?? {});
    if ('text' in result) {
      return Promise.resolve(new Response(result.text, { status: result.status }));
    }
    return Promise.resolve(new Response(JSON.stringify(result.body), { status: result.status }));
  }) as typeof fetch;
  return { impl, calls };
}

describe('StripeReportingClient', () => {
  it('creates an itemized ReportRun with customer_id in columns', async () => {
    const { impl, calls } = fakeFetch(() => ({ status: 200, body: { id: 'frr_1', status: 'pending', report_type: ITEMIZED_REPORT_TYPE } }));
    const client = new StripeReportingClient({ secretKey: 'sk_test_x', fetchImpl: impl, apiBase: 'https://api.stripe.com' });

    const run = await client.createReportRun({
      reportType: ITEMIZED_REPORT_TYPE,
      intervalStart: 1755302400,
      intervalEnd: 1755388800,
    });
    expect(run.id).toBe('frr_1');
    const body = String(calls[0]?.init.body);
    expect(body).toContain('report_type=balance_change_from_activity.itemized.7');
    expect(decodeURIComponent(body)).toContain('parameters[columns][]=customer_id');
    expect(new Headers(calls[0]?.init.headers).get('stripe-version')).toBe(STRIPE_API_VERSION);
    expect(new Headers(calls[0]?.init.headers).get('idempotency-key')).toContain('itemized.7');
  });

  it('downloads result.url as text', async () => {
    const { impl } = fakeFetch(() => ({ status: 200, text: 'balance_transaction_id,gross\ntxn_1,10.00\n' }));
    const client = new StripeReportingClient({ secretKey: 'sk_test_x', fetchImpl: impl });
    const csv = await client.downloadResult('https://files.stripe.com/v1/files/file_1/contents');
    expect(csv).toContain('txn_1');
  });

  it('loads a balance transaction for the charge fallback', async () => {
    const { impl, calls } = fakeFetch(() => ({ status: 200, body: { id: 'txn_1', amount: 1000, fee: 59, net: 941, currency: 'usd' } }));
    const client = new StripeReportingClient({ secretKey: 'sk_test_x', fetchImpl: impl, apiBase: 'https://api.stripe.com' });
    const bt = await client.getBalanceTransaction('txn_1');
    expect(bt.fee).toBe(59);
    expect(calls[0]?.url).toBe('https://api.stripe.com/v1/balance_transactions/txn_1');
  });

  it('throws StripeHttpError on a non-2xx', async () => {
    const { impl } = fakeFetch(() => ({ status: 400, body: { error: { message: 'interval not available' } } }));
    const client = new StripeReportingClient({ secretKey: 'sk_test_x', fetchImpl: impl });
    await expect(
      client.createReportRun({ reportType: 'balance.summary.2', intervalStart: 1, intervalEnd: 2 }),
    ).rejects.toMatchObject({ name: 'StripeHttpError', status: 400 });
    expect(StripeHttpError).toBeDefined();
  });
});
