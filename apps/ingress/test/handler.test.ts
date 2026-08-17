import { createHmac } from 'node:crypto';

import { __setSecretCache } from '@stripe-sage/aws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGINAL = { ...process.env };
const SECRET = 'whsec_test';

function signed(body: string, secret = SECRET, t = Math.floor(Date.now() / 1000)): string {
  const sig = createHmac('sha256', secret).update(`${String(t)}.${body}`).digest('hex');
  return `t=${String(t)},v1=${sig}`;
}

const INVOICE_BODY = JSON.stringify({
  id: 'evt_1',
  type: 'invoice.finalized',
  data: { object: { id: 'in_a', customer: 'cus_a', created: Date.UTC(2025, 11, 30, 12) / 1000, currency: 'usd', lines: { data: [] } } },
});

/** Capture what the handler would enqueue, without an SQS client. */
const enqueued: unknown[] = [];
vi.mock('@stripe-sage/aws', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@stripe-sage/aws')>();
  return {
    ...actual,
    QueuePublisher: class {
      enqueue(message: unknown): Promise<string> {
        enqueued.push(message);
        return Promise.resolve('msg-1');
      }
    },
  };
});

const { handler } = await import('../src/handler.js');

beforeEach(() => {
  enqueued.length = 0;
  __setSecretCache({ STRIPE_WEBHOOK_SECRET: SECRET });
  process.env['SQS_QUEUE_URL'] = 'https://sqs.local/queue';
});
afterEach(() => {
  process.env = { ...ORIGINAL };
  __setSecretCache(undefined);
});

describe('ingress handler', () => {
  it('accepts a signed invoice.finalized and queues it with its window', async () => {
    const result = await handler({
      headers: { 'Stripe-Signature': signed(INVOICE_BODY) },
      body: INVOICE_BODY,
    });

    expect(result.statusCode).toBe(202);
    expect(enqueued).toEqual([
      expect.objectContaining({ mode: 'invoice', eventId: 'evt_1', invoiceId: 'in_a', windowId: '2025-12-W5' }),
    ]);
  });

  it('decodes a base64 body before verifying, since the signature covers raw bytes', async () => {
    const result = await handler({
      headers: { 'stripe-signature': signed(INVOICE_BODY) },
      body: Buffer.from(INVOICE_BODY, 'utf8').toString('base64'),
      isBase64Encoded: true,
    });
    expect(result.statusCode).toBe(202);
  });

  it('queues PRD event types as stripe-event (store only)', async () => {
    const body = JSON.stringify({
      id: 'evt_2',
      type: 'payout.paid',
      data: { object: { id: 'po_1', amount: 50 } },
    });
    const result = await handler({ headers: { 'stripe-signature': signed(body) }, body });

    expect(result.statusCode).toBe(202);
    expect(enqueued).toEqual([
      {
        mode: 'stripe-event',
        eventId: 'evt_2',
        eventType: 'payout.paid',
        objectId: 'po_1',
        object: { id: 'po_1', amount: 50 },
      },
    ]);
  });

  it('returns 200 and queues nothing for an event type we do not act on', async () => {
    // A 4xx would make Stripe retry an event we will never want.
    const body = JSON.stringify({ id: 'evt_2', type: 'product.created', data: { object: { id: 'prod_1' } } });
    const result = await handler({ headers: { 'stripe-signature': signed(body) }, body });

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toMatchObject({ accepted: true, acted: false });
    expect(enqueued).toEqual([]);
  });

  it('returns 401 on a bad signature so Stripe retries a rotated secret', async () => {
    const result = await handler({
      headers: { 'stripe-signature': signed(INVOICE_BODY, 'whsec_wrong') },
      body: INVOICE_BODY,
    });
    expect(result.statusCode).toBe(401);
    expect(enqueued).toEqual([]);
  });

  it('returns 401 when the signature header is missing entirely', async () => {
    const result = await handler({ headers: {}, body: INVOICE_BODY });
    expect(result.statusCode).toBe(401);
  });

  it('returns 400 for a verified but malformed event — retrying cannot help', async () => {
    const body = JSON.stringify({ nope: true });
    const result = await handler({ headers: { 'stripe-signature': signed(body) }, body });
    expect(result.statusCode).toBe(400);
  });

  it('returns 500 when the webhook secret is not configured', async () => {
    __setSecretCache({});
    const result = await handler({
      headers: { 'stripe-signature': signed(INVOICE_BODY) },
      body: INVOICE_BODY,
    });
    expect(result.statusCode).toBe(500);
  });

  it('never echoes the request body back', async () => {
    const result = await handler({
      headers: { 'stripe-signature': signed(INVOICE_BODY, 'whsec_wrong') },
      body: INVOICE_BODY,
    });
    expect(result.body).not.toContain('cus_a');
  });
});

describe('ingress handler — Intacct AR webhook', () => {
  beforeEach(() => {
    __setSecretCache({
      STRIPE_WEBHOOK_SECRET: SECRET,
      INTACCT_WEBHOOK_SECRET: 'intacct-secret',
    });
  });

  it('queues sage-to-stripe with the Intacct record key', async () => {
    const body = JSON.stringify({ sageInvoiceKey: '36', state: 'Posted' });
    const result = await handler({
      rawPath: '/intacct/webhook',
      headers: { 'X-Intacct-Webhook-Secret': 'intacct-secret' },
      body,
    });

    expect(result.statusCode).toBe(202);
    expect(enqueued).toEqual([{ mode: 'sage-to-stripe', sageInvoiceKey: '36' }]);
    expect(result.body).not.toContain('intacct-secret');
  });

  it('returns 401 when the shared secret is wrong', async () => {
    const result = await handler({
      rawPath: '/intacct/webhook',
      headers: { 'X-Intacct-Webhook-Secret': 'nope' },
      body: JSON.stringify({ sageInvoiceKey: '36' }),
    });
    expect(result.statusCode).toBe(401);
    expect(enqueued).toEqual([]);
  });

  it('returns 200 and queues nothing for a non-invoice object', async () => {
    const result = await handler({
      rawPath: '/intacct/webhook',
      headers: { 'x-intacct-webhook-secret': 'intacct-secret' },
      body: JSON.stringify({ object: 'general-ledger/journal-entry', key: '1' }),
    });
    expect(result.statusCode).toBe(200);
    expect(enqueued).toEqual([]);
  });

  it('accepts Smart Event form arguments with the secret in the body', async () => {
    const result = await handler({
      rawPath: '/intacct/webhook',
      body: 'sageInvoiceKey=36\nwebhookSecret=intacct-secret',
    });

    expect(result.statusCode).toBe(202);
    expect(enqueued).toEqual([{ mode: 'sage-to-stripe', sageInvoiceKey: '36' }]);
    expect(result.body).not.toContain('intacct-secret');
  });

  it('accepts the secret as a query parameter', async () => {
    const result = await handler({
      rawPath: '/intacct/webhook',
      queryStringParameters: { secret: 'intacct-secret' },
      body: 'sageInvoiceKey=36',
    });

    expect(result.statusCode).toBe(202);
    expect(enqueued).toEqual([{ mode: 'sage-to-stripe', sageInvoiceKey: '36' }]);
  });
});
