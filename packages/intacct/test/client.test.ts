import { buildArInvoiceJournal, ERO_AUTOHUB_PROFILE } from '@stripe-sage/core';
import { describe, expect, it } from 'vitest';

import { IntacctClient, StaticTokenProvider } from '../src/client.js';

const LINES = buildArInvoiceJournal(
  [
    {
      stripeInvoiceId: 'in_a',
      stripeLineId: 'il_1',
      customerId: 'cus_x',
      customerName: 'Castle Mazda',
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

function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = ((url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return Promise.resolve(
      new Response(body === undefined ? '' : JSON.stringify(body), { status }),
    );
  }) as typeof fetch;
  return { impl, calls };
}

describe('IntacctClient', () => {
  it('dry-run builds and returns the payload without touching the network', async () => {
    const { impl, calls } = fakeFetch(200, {});
    const client = new IntacctClient({
      baseUrl: 'https://sandbox.example',
      tokenProvider: new StaticTokenProvider('tok'),
      dryRun: true,
      fetchImpl: impl,
    });

    const result = await client.postJournalEntry(LINES);
    expect(result.posted).toBe(false);
    expect(result.payload.glJournal.id).toBe('GL-AR');
    expect(calls).toHaveLength(0);
  });

  it('posts to the journal-entry resource with a bearer token', async () => {
    const { impl, calls } = fakeFetch(201, { 'ia::result': { key: '12345' } });
    const client = new IntacctClient({
      baseUrl: 'https://sandbox.example',
      tokenProvider: new StaticTokenProvider('tok-abc'),
      fetchImpl: impl,
    });

    const result = await client.postJournalEntry(LINES);
    expect(result).toMatchObject({ posted: true, intacctRef: '12345' });

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.url).toBe('https://sandbox.example/objects/general-ledger/journal-entry');
    expect(call!.init.method).toBe('POST');
    expect(new Headers(call!.init.headers).get('authorization')).toBe('Bearer tok-abc');

    const sent = JSON.parse(String(call!.init.body)) as { lines: unknown[] };
    expect(sent.lines).toHaveLength(3);
  });

  it('tolerates a response without a recognizable ref', async () => {
    const { impl } = fakeFetch(201, { unexpected: 'shape' });
    const client = new IntacctClient({
      baseUrl: 'https://sandbox.example',
      tokenProvider: new StaticTokenProvider('tok'),
      fetchImpl: impl,
    });

    const result = await client.postJournalEntry(LINES);
    expect(result).toMatchObject({ posted: true, intacctRef: undefined });
  });

  it('throws IntacctHttpError with status and body on a non-2xx response', async () => {
    const { impl } = fakeFetch(400, { 'ia::error': 'bad account' });
    const client = new IntacctClient({
      baseUrl: 'https://sandbox.example',
      tokenProvider: new StaticTokenProvider('tok'),
      fetchImpl: impl,
    });

    await expect(client.postJournalEntry(LINES)).rejects.toMatchObject({
      name: 'IntacctHttpError',
      status: 400,
    });
  });

  it('surfaces nested Intacct dimension errors instead of truncating GL-0951', async () => {
    const { impl } = fakeFetch(422, {
      'ia::result': {
        'ia::error': {
          code: 'operationFailed',
          message: 'POST request on objects/general-ledger/journal-entry object was unsuccessful',
          errorId: 'REST-7001',
          additionalInfo: { messageId: 'IA.REQUEST_ON_OBJECT_FAILED' },
          details: [
            {
              errorId: 'GL-0951',
              code: 'unableToCreateRecordError',
              message: 'Could not create a journal-entry. Check errors on specified resources for more details.',
              details: [
                {
                  errorId: 'GL-0104',
                  message: 'Item ID is required for this account',
                  additionalInfo: {
                    messageId: 'IA.ITEM_REQUIRED',
                    placeholders: { ACCOUNT: '11001' },
                  },
                },
              ],
            },
          ],
        },
      },
    });
    const client = new IntacctClient({
      baseUrl: 'https://sandbox.example',
      tokenProvider: new StaticTokenProvider('tok'),
      fetchImpl: impl,
    });

    await expect(client.postJournalEntry(LINES)).rejects.toThrow(/GL-0104.*IA.ITEM_REQUIRED.*Item ID is required/);
  });

  it('lists AR invoices over GET even when dry-run is on', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const impl = ((url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      const href = String(url);
      const body = href.includes('invoice-line')
        ? { 'ia::result': [] }
        : {
            'ia::result': [
              {
                key: '36',
                customer: { id: 'cus_x' },
                state: 'posted',
                invoiceDate: '2026-08-13',
                currency: 'USD',
                lines: [],
              },
            ],
          };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    }) as typeof fetch;
    const client = new IntacctClient({
      baseUrl: 'https://sandbox.example',
      tokenProvider: new StaticTokenProvider('tok'),
      dryRun: true,
      fetchImpl: impl,
    });

    const invoices = await client.listArInvoices({ top: 10 });
    expect(invoices[0]?.id).toBe('36');
    expect(calls[0]!.url).toBe(
      'https://sandbox.example/objects/accounts-receivable/invoice?$top=10&$orderby=whenCreated%20desc',
    );
    expect(calls[0]!.url).not.toContain('$expand');
    expect(calls[0]!.init.method).toBe('GET');
    expect(calls.some((c) => c.url.includes('invoice-line'))).toBe(true);
  });

  it('loads lines in a second GET when the header has none', async () => {
    const calls: string[] = [];
    const impl = ((url: string | URL | Request) => {
      const href = String(url);
      calls.push(href);
      const body = href.includes('invoice-line')
        ? {
            'ia::result': [
              { key: '1', description: 'Online Offer', txnAmount: '25.00', item: { id: 'PR-003' } },
            ],
          }
        : {
            'ia::result': {
              key: '36',
              customer: { id: 'cus_x' },
              state: 'posted',
              invoiceDate: '2026-08-13',
              currency: 'USD',
              totalAmount: '25.00',
            },
          };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    }) as typeof fetch;
    const client = new IntacctClient({
      baseUrl: 'https://sandbox.example',
      tokenProvider: new StaticTokenProvider('tok'),
      fetchImpl: impl,
    });

    const invoice = await client.getArInvoice('36');
    expect(calls).toEqual(
      expect.arrayContaining([
        'https://sandbox.example/objects/accounts-receivable/invoice/36',
        "https://sandbox.example/objects/accounts-receivable/invoice-line?$filter=invoice.key%20eq%20'36'",
      ]),
    );
    expect(invoice.lines).toEqual([
      { id: '1', itemCode: 'PR-003', description: 'Online Offer', amount: '25.00' },
    ]);
  });

  it('fetches the AR header and lines in parallel', async () => {
    let inflight = 0;
    let maxInflight = 0;
    const impl = (async (url: string | URL | Request) => {
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      await new Promise((resolve) => setTimeout(resolve, 25));
      inflight -= 1;
      const href = String(url);
      const body = href.includes('invoice-line')
        ? { 'ia::result': [] }
        : {
            'ia::result': {
              key: '36',
              customer: { id: 'cus_x' },
              state: 'posted',
              invoiceDate: '2026-08-13',
              currency: 'USD',
              totalAmount: '25.00',
            },
          };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    const client = new IntacctClient({
      baseUrl: 'https://sandbox.example',
      tokenProvider: new StaticTokenProvider('tok'),
      fetchImpl: impl,
    });

    await client.getArInvoice('36');
    expect(maxInflight).toBeGreaterThanOrEqual(2);
  });

  it('patches the AR invoice with the Stripe id and skips the network in dry-run', async () => {
    const { impl, calls } = fakeFetch(200, { 'ia::result': { key: '36' } });
    const live = new IntacctClient({
      baseUrl: 'https://sandbox.example',
      tokenProvider: new StaticTokenProvider('tok'),
      fetchImpl: impl,
    });
    await live.patchArInvoice('36', { referenceNumber: 'in_1' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://sandbox.example/objects/accounts-receivable/invoice/36');
    expect(calls[0]?.init.method).toBe('PATCH');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ referenceNumber: 'in_1' });

    const dry = new IntacctClient({
      baseUrl: 'https://sandbox.example',
      tokenProvider: new StaticTokenProvider('tok'),
      dryRun: true,
      fetchImpl: impl,
    });
    await dry.patchArInvoice('36', { referenceNumber: 'in_1' });
    expect(calls).toHaveLength(1);
  });

  it('dry-run AR payment builds the payload without posting', async () => {
    const { impl, calls } = fakeFetch(200, {});
    const client = new IntacctClient({
      baseUrl: 'https://sandbox.example',
      tokenProvider: new StaticTokenProvider('tok'),
      dryRun: true,
      fetchImpl: impl,
    });
    const result = await client.createArPayment({
      sageInvoiceKey: '66',
      customerId: 'cus_x',
      amountCents: 100,
      receivedDate: '2026-08-16',
      cashGlAccount: '10000',
      paymentMethod: 'creditCard',
      documentNumber: 'in_1',
      description: 'Stripe in_1',
    });
    expect(result.posted).toBe(false);
    expect(calls).toEqual([]);
  });

  it('posts an AR payment to /objects/accounts-receivable/payment', async () => {
    const { impl, calls } = fakeFetch(200, { 'ia::result': { key: 'PAY-9' } });
    const client = new IntacctClient({
      baseUrl: 'https://sandbox.example',
      tokenProvider: new StaticTokenProvider('tok'),
      fetchImpl: impl,
    });
    const result = await client.createArPayment({
      sageInvoiceKey: '66',
      customerId: 'cus_x',
      amountCents: 100,
      receivedDate: '2026-08-16',
      cashGlAccount: '10000',
      paymentMethod: 'creditCard',
      documentNumber: 'in_1',
      description: 'Stripe in_1',
    });
    expect(result).toMatchObject({ posted: true, intacctRef: 'PAY-9' });
    expect(calls[0]?.url).toBe('https://sandbox.example/objects/accounts-receivable/payment');
    expect(calls[0]?.init.method).toBe('POST');
  });

  it('posts ARPYMT to the XML gateway when sender credentials are set', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const impl = ((url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return Promise.resolve(
        new Response(
          '<response><operation><result><status>success</status><data><ARPYMT><RECORDNO>12</RECORDNO></ARPYMT></data></result></operation></response>',
          { status: 200, headers: { 'content-type': 'application/xml' } },
        ),
      );
    }) as typeof fetch;
    const client = new IntacctClient({
      baseUrl: 'https://api.intacct.com/ia/api/v1',
      tokenProvider: new StaticTokenProvider('tok'),
      fetchImpl: impl,
      xml: {
        senderId: 'demo-sender',
        senderPassword: 'sender-secret',
        companyId: 'emsofttech-imp',
        userId: 'stripe_sage_api',
        userPassword: 'user-secret',
        gatewayUrl: 'https://api.intacct.com/ia/xml/xmlgw.phtml',
      },
    });
    const result = await client.createArPayment({
      sageInvoiceKey: '85',
      customerId: 'cus_x',
      amountCents: 100,
      receivedDate: '2026-08-17',
      cashGlAccount: '10000',
      paymentMethod: 'creditCard',
      documentNumber: 'in_1',
      description: 'Stripe in_1',
    });
    expect(result).toMatchObject({ posted: true, intacctRef: '12' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.intacct.com/ia/xml/xmlgw.phtml');
    const body = String(calls[0]?.init.body);
    expect(body).toContain('<RECEIPTDATE>08/17/2026</RECEIPTDATE>');
    expect(body).toContain('<UNDEPOSITEDACCOUNTNO>10000</UNDEPOSITEDACCOUNTNO>');
    expect(body).not.toContain('/objects/accounts-receivable/payment');
  });

  it('treats HTTP 200 XML function failure as an error', async () => {
    const impl = (() =>
      Promise.resolve(
        new Response(
          '<response><operation><result><status>failure</status><errormessage><error><errorno>AR-0033</errorno><description2>Enter a valid receipt date</description2></error></errormessage></result></operation></response>',
          { status: 200 },
        ),
      )) as typeof fetch;
    const client = new IntacctClient({
      baseUrl: 'https://api.intacct.com/ia/api/v1',
      tokenProvider: new StaticTokenProvider('tok'),
      fetchImpl: impl,
      xml: {
        senderId: 'demo-sender',
        senderPassword: 'sender-secret',
        companyId: 'co',
        userId: 'user',
        userPassword: 'user-secret',
        gatewayUrl: 'https://api.intacct.com/ia/xml/xmlgw.phtml',
      },
    });
    await expect(
      client.createArPayment({
        sageInvoiceKey: '85',
        customerId: 'cus_x',
        amountCents: 100,
        receivedDate: '2026-08-17',
        cashGlAccount: '10000',
        paymentMethod: 'creditCard',
        documentNumber: 'in_1',
        description: 'Stripe in_1',
      }),
    ).rejects.toThrow(/AR-0033/);
  });

  it('does not treat XML control success plus login failure as a posted payment', async () => {
    const impl = (() =>
      Promise.resolve(
        new Response(
          '<response><control><status>success</status></control><operation><authentication><status>failure</status></authentication><errormessage><error><errorno>XL03000006</errorno><description2>Login information is incorrect</description2></error></errormessage></operation></response>',
          { status: 200 },
        ),
      )) as typeof fetch;
    const client = new IntacctClient({
      baseUrl: 'https://api.intacct.com/ia/api/v1',
      tokenProvider: new StaticTokenProvider('tok'),
      fetchImpl: impl,
      xml: {
        senderId: 'demo-sender',
        senderPassword: 'sender-secret',
        companyId: 'co',
        userId: 'user',
        userPassword: 'user-secret',
        gatewayUrl: 'https://api.intacct.com/ia/xml/xmlgw.phtml',
      },
    });
    await expect(
      client.createArPayment({
        sageInvoiceKey: '85',
        customerId: 'cus_x',
        amountCents: 100,
        receivedDate: '2026-08-17',
        cashGlAccount: '10000',
        paymentMethod: 'creditCard',
        documentNumber: 'in_1',
        description: 'Stripe in_1',
      }),
    ).rejects.toThrow(/XL03000006/);
  });
});
