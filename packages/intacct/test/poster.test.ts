import { buildArInvoiceJournal, ERO_AUTOHUB_PROFILE } from '@stripe-sage/core';
import { describe, expect, it } from 'vitest';

import { IntacctClient, StaticTokenProvider } from '../src/client.js';
import { asJournalPoster } from '../src/poster.js';

const LINES = buildArInvoiceJournal(
  [
    {
      stripeInvoiceId: 'in_a',
      stripeLineId: 'il_1',
      customerId: 'cus_x',
      customerName: 'Castle Mazda Downers Grove',
      itemCode: 'PR-007',
      invoiceDate: '2025-12-29',
      grossCents: 139500,
      discountCents: 44500,
    },
  ],
  {
    postingDate: '2025-12-31',
    description: 'JE to Record AR Stripe invoice Dec 29 to 31',
    tenant: ERO_AUTOHUB_PROFILE,
  },
);

function client(opts: { status?: number; body?: unknown; dryRun?: boolean; serviceProviderField?: string }) {
  const calls: { body: unknown }[] = [];
  const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) => {
    calls.push({ body: JSON.parse(String(init?.body)) });
    return Promise.resolve(
      new Response(JSON.stringify(opts.body ?? { 'ia::result': { key: 'IJE-77' } }), {
        status: opts.status ?? 201,
      }),
    );
  }) as typeof fetch;

  return {
    calls,
    instance: new IntacctClient({
      baseUrl: 'https://sandbox.example',
      tokenProvider: new StaticTokenProvider('tok'),
      fetchImpl,
      ...(opts.dryRun === true ? { dryRun: true } : {}),
      ...(opts.serviceProviderField !== undefined
        ? { payload: { serviceProviderField: opts.serviceProviderField } }
        : {}),
    }),
  };
}

describe('asJournalPoster', () => {
  it('presents a client as the JournalPoster the orchestrator expects', async () => {
    const { instance, calls } = client({});
    const result = await asJournalPoster(instance).post(LINES);

    expect(result).toEqual({ posted: true, intacctRef: 'IJE-77' });
    expect(calls).toHaveLength(1);
  });

  it('preserves the dry-run contract — nothing sent, posted: false', async () => {
    // runArBatch reads posted:false as "release the claims", so this is what
    // lets the whole pipeline run against real data with no durable effect.
    const { instance, calls } = client({ dryRun: true });
    expect(await asJournalPoster(instance).post(LINES)).toEqual({ posted: false });
    expect(calls, 'no network call in dry run').toHaveLength(0);
  });

  it('reports a posted entry whose reference the response did not carry', async () => {
    const { instance } = client({ body: { unexpected: 'shape' } });
    expect(await asJournalPoster(instance).post(LINES)).toEqual({
      posted: true,
      intacctRef: undefined,
    });
  });

  it('lets transport errors propagate so the orchestrator releases its claims', async () => {
    const { instance } = client({ status: 400, body: { 'ia::error': 'bad account' } });
    await expect(asJournalPoster(instance).post(LINES)).rejects.toMatchObject({
      name: 'IntacctHttpError',
      status: 400,
    });
  });

  it('carries the tenant profile SERVICE_PROVIDER setting onto the wire (Q3)', async () => {
    const { instance, calls } = client({ serviceProviderField: 'SERVICE_PROVIDER' });
    await asJournalPoster(instance).post(LINES);

    const sent = calls[0]!.body as { lines: Record<string, unknown>[] };
    expect(sent.lines[0]!['SERVICE_PROVIDER']).toBe('Castle Mazda Downers Grove');
  });

  it('omits SERVICE_PROVIDER when the profile does not name a field', async () => {
    const { instance, calls } = client({});
    await asJournalPoster(instance).post(LINES);

    expect(JSON.stringify(calls[0]!.body)).not.toContain('Castle Mazda');
  });
});
