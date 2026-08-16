import { describe, expect, it } from 'vitest';

import { StripeHttpError, StripeInvoiceClient, STRIPE_API_VERSION } from '../src/invoices.js';
import type { StripeCollectionDraft } from '@stripe-sage/core';

const DRAFT: StripeCollectionDraft = {
  sageInvoiceId: '36',
  sageInvoiceNumber: 'INV-36',
  customerId: 'cus_demo',
  currency: 'usd',
  invoiceDate: '2026-08-13',
  lines: [{ sageLineId: '1', description: 'PR-003 Online Offer', amountCents: 50000 }],
};

function fakeFetch(handler: (url: string, init: RequestInit) => { status: number; body: unknown }) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = ((url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const { status, body } = handler(String(url), init ?? {});
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }) as typeof fetch;
  return { impl, calls };
}

describe('StripeInvoiceClient', () => {
  it('dry-run returns the form bodies and never calls Stripe', async () => {
    const { impl, calls } = fakeFetch(() => ({ status: 200, body: {} }));
    const client = new StripeInvoiceClient({ secretKey: 'sk_test_x', dryRun: true, fetchImpl: impl });

    const result = await client.create(DRAFT);
    expect(result.created).toBe(false);
    expect(calls).toHaveLength(0);
    if (result.created) return;
    const payload = result.payload as { invoice: Record<string, string>; lines: Record<string, string>[] };
    expect(payload.invoice.customer).toBe('cus_demo');
    expect(payload.invoice.collection_method).toBe('send_invoice');
    expect(payload.lines[0]?.amount).toBe('50000');
  });

  it('creates, attaches line items, and finalizes with Sage-derived idempotency keys', async () => {
    const { impl, calls } = fakeFetch((url) => {
      if (url.endsWith('/v1/invoices')) return { status: 200, body: { id: 'in_1' } };
      if (url.includes('/invoiceitems')) return { status: 200, body: { id: 'ii_1' } };
      if (url.includes('/finalize')) {
        return { status: 200, body: { id: 'in_1', hosted_invoice_url: 'https://invoice.stripe.com/i/x' } };
      }
      return { status: 404, body: { error: { message: url } } };
    });

    const client = new StripeInvoiceClient({ secretKey: 'sk_test_x', fetchImpl: impl, apiBase: 'https://api.stripe.com' });
    const result = await client.create(DRAFT);

    expect(result).toEqual({
      created: true,
      stripeInvoiceId: 'in_1',
      hostedInvoiceUrl: 'https://invoice.stripe.com/i/x',
    });
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.stripe.com/v1/invoices',
      'https://api.stripe.com/v1/invoiceitems',
      'https://api.stripe.com/v1/invoices/in_1/finalize',
    ]);

    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get('authorization')).toBe('Bearer sk_test_x');
    expect(headers.get('stripe-version')).toBe(STRIPE_API_VERSION);
    expect(headers.get('idempotency-key')).toBe('sage-to-stripe:36:invoice');
    expect(new Headers(calls[1]!.init.headers).get('idempotency-key')).toBe('sage-to-stripe:36:line:1');
    expect(calls).toHaveLength(3); // no /send unless opted in
  });

  it('attaches every line item in parallel before finalize', async () => {
    let inflight = 0;
    let maxInflight = 0;
    const calls: { url: string; init: RequestInit }[] = [];
    const impl = ((url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      calls.push({ url: href, init: init ?? {} });
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      const isItem = href.includes('/invoiceitems');
      const payload = href.endsWith('/v1/invoices')
        ? { id: 'in_1' }
        : isItem
          ? { id: 'ii_x' }
          : href.includes('/finalize')
            ? { id: 'in_1', hosted_invoice_url: 'https://invoice.stripe.com/i/x' }
            : { error: { message: href } };
      const status = href.includes('/v1/invoices') || isItem ? 200 : 404;
      return new Promise<Response>((resolve) => {
        setTimeout(() => {
          inflight -= 1;
          resolve(new Response(JSON.stringify(payload), { status }));
        }, isItem ? 20 : 0);
      });
    }) as typeof fetch;

    const client = new StripeInvoiceClient({
      secretKey: 'sk_test_x',
      fetchImpl: impl,
      apiBase: 'https://api.stripe.com',
    });
    await client.create({
      ...DRAFT,
      lines: [
        { sageLineId: '1', description: 'A', amountCents: 100 },
        { sageLineId: '2', description: 'B', amountCents: 200 },
      ],
    });

    expect(calls.filter((c) => c.url.includes('/invoiceitems'))).toHaveLength(2);
    expect(calls.at(-1)?.url).toContain('/finalize');
    expect(maxInflight).toBeGreaterThanOrEqual(2);
  });

  it('throws StripeHttpError on a non-2xx', async () => {
    const { impl } = fakeFetch(() => ({ status: 400, body: { error: { message: 'no such customer' } } }));
    const client = new StripeInvoiceClient({ secretKey: 'sk_test_x', fetchImpl: impl });
    await expect(client.create(DRAFT)).rejects.toMatchObject({ name: 'StripeHttpError', status: 400 });
    expect(StripeHttpError).toBeDefined();
  });
});
