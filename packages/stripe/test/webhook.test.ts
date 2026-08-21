import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { WebhookError, classifyStripeEvent, verifyStripeSignature } from '../src/webhook.js';

const SECRET = 'whsec_test_secret';
const NOW = 1_767_000_000;

function sign(payload: string, opts: { secret?: string; timestamp?: number } = {}): string {
  const t = opts.timestamp ?? NOW;
  const sig = createHmac('sha256', opts.secret ?? SECRET)
    .update(`${String(t)}.${payload}`)
    .digest('hex');
  return `t=${String(t)},v1=${sig}`;
}

const BODY = JSON.stringify({ id: 'evt_1', type: 'invoice.finalized', data: { object: { id: 'in_a' } } });

describe('verifyStripeSignature', () => {
  it('accepts a valid, fresh signature', () => {
    expect(() =>
      verifyStripeSignature({
        payload: BODY,
        signatureHeader: sign(BODY),
        secret: SECRET,
        nowEpochSeconds: NOW,
      }),
    ).not.toThrow();
  });

  it('accepts when any one of several v1 signatures matches (secret rotation)', () => {
    const good = sign(BODY);
    const header = `${good},v1=${'0'.repeat(64)}`;
    expect(() =>
      verifyStripeSignature({ payload: BODY, signatureHeader: header, secret: SECRET, nowEpochSeconds: NOW }),
    ).not.toThrow();
  });

  it.each([
    ['tampered payload', { payload: BODY.replace('in_a', 'in_b'), header: sign(BODY), now: NOW }, 'WEBHOOK_BAD_SIGNATURE'],
    ['wrong secret', { payload: BODY, header: sign(BODY, { secret: 'whsec_other' }), now: NOW }, 'WEBHOOK_BAD_SIGNATURE'],
    ['stale timestamp', { payload: BODY, header: sign(BODY, { timestamp: NOW - 301 }), now: NOW }, 'WEBHOOK_STALE_TIMESTAMP'],
    ['future timestamp', { payload: BODY, header: sign(BODY, { timestamp: NOW + 301 }), now: NOW }, 'WEBHOOK_STALE_TIMESTAMP'],
    ['missing v1', { payload: BODY, header: `t=${String(NOW)}`, now: NOW }, 'WEBHOOK_BAD_HEADER'],
    ['garbage header', { payload: BODY, header: 'not-a-header', now: NOW }, 'WEBHOOK_BAD_HEADER'],
  ])('rejects %s', (_label, { payload, header, now }, code) => {
    try {
      verifyStripeSignature({ payload, signatureHeader: header, secret: SECRET, nowEpochSeconds: now });
      expect.unreachable('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(WebhookError);
      expect((e as WebhookError).code).toBe(code);
    }
  });

  it('honors a custom tolerance', () => {
    const header = sign(BODY, { timestamp: NOW - 301 });
    expect(() =>
      verifyStripeSignature({
        payload: BODY,
        signatureHeader: header,
        secret: SECRET,
        nowEpochSeconds: NOW,
        toleranceSeconds: 600,
      }),
    ).not.toThrow();
  });
});

describe('classifyStripeEvent', () => {
  it('routes invoice.finalized to the AR pipeline with the invoice attached', () => {
    const decision = classifyStripeEvent(BODY);
    expect(decision).toEqual({
      kind: 'ar-invoice',
      eventId: 'evt_1',
      eventType: 'invoice.finalized',
      invoice: { id: 'in_a' },
    });
  });

  it('records payout.paid for later builders instead of ignoring it', () => {
    const body = JSON.stringify({
      id: 'evt_2',
      type: 'payout.paid',
      data: { object: { id: 'po_1', amount: 100 } },
    });
    expect(classifyStripeEvent(body)).toEqual({
      kind: 'record',
      eventId: 'evt_2',
      eventType: 'payout.paid',
      objectId: 'po_1',
      object: { id: 'po_1', amount: 100 },
    });
  });

  it('still ignores event types the PRD does not list', () => {
    const body = JSON.stringify({ id: 'evt_x', type: 'product.created', data: { object: { id: 'prod_1' } } });
    expect(classifyStripeEvent(body)).toEqual({
      kind: 'ignored',
      eventId: 'evt_x',
      eventType: 'product.created',
    });
  });

  it.each([
    ['non-JSON body', 'not json'],
    ['non-object event', '"string"'],
    ['missing id/type', JSON.stringify({ data: {} })],
    ['finalized without data.object', JSON.stringify({ id: 'evt_3', type: 'invoice.finalized' })],
  ])('rejects %s', (_label, body) => {
    expect(() => classifyStripeEvent(body)).toThrow(WebhookError);
  });
});

describe('terminal invoice states', () => {
  it('records invoice.voided and invoice.marked_uncollectible', () => {
    // Both arrive after the receivable is already in Sage under on_finalized,
    // so classifying them `ignored` lost the only signal that it should not be.
    for (const type of ['invoice.voided', 'invoice.marked_uncollectible']) {
      const decision = classifyStripeEvent(
        JSON.stringify({ id: `evt_${type}`, type, data: { object: { id: 'in_x' } } }),
      );
      expect(decision.kind).toBe('record');
      expect(decision.eventType).toBe(type);
    }
  });
});
