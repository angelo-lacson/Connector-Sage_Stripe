import { describe, expect, it } from 'vitest';

import {
  classifyIntacctWebhook,
  IntacctWebhookError,
  presentedIntacctWebhookSecret,
  verifyIntacctWebhookSecret,
} from '../src/webhook.js';

describe('verifyIntacctWebhookSecret', () => {
  it('accepts an exact match', () => {
    expect(() => verifyIntacctWebhookSecret('s3cret', 's3cret')).not.toThrow();
  });

  it('rejects a mismatch or empty presentation', () => {
    expect(() => verifyIntacctWebhookSecret('nope', 's3cret')).toThrow(IntacctWebhookError);
    expect(() => verifyIntacctWebhookSecret('', 's3cret')).toThrow(IntacctWebhookError);
  });
});

describe('presentedIntacctWebhookSecret', () => {
  it('reads the Smart Event header or a Bearer token', () => {
    expect(presentedIntacctWebhookSecret({ headers: { 'X-Intacct-Webhook-Secret': 'abc' } })).toBe('abc');
    expect(presentedIntacctWebhookSecret({ headers: { authorization: 'Bearer abc' } })).toBe('abc');
  });

  it('reads query or body fields when Sage cannot set a header', () => {
    expect(presentedIntacctWebhookSecret({ query: { secret: 'abc' } })).toBe('abc');
    expect(presentedIntacctWebhookSecret({ bodyFields: { webhookSecret: 'abc' } })).toBe('abc');
  });
});

describe('classifyIntacctWebhook', () => {
  it('reads the documented Smart Event template', () => {
    expect(classifyIntacctWebhook(JSON.stringify({ sageInvoiceKey: '36', state: 'Posted' }))).toEqual({
      kind: 'ar-invoice',
      sageInvoiceKey: '36',
    });
  });

  it('reads REST-style resource.key and RECORDNO', () => {
    expect(classifyIntacctWebhook(JSON.stringify({ resource: { key: 36 } }))).toEqual({
      kind: 'ar-invoice',
      sageInvoiceKey: '36',
    });
    expect(classifyIntacctWebhook(JSON.stringify({ RECORDNO: '36' }))).toEqual({
      kind: 'ar-invoice',
      sageInvoiceKey: '36',
    });
  });

  it('ignores non-invoice objects rather than queueing them', () => {
    expect(classifyIntacctWebhook(JSON.stringify({ object: 'accounts-payable/bill', key: '9' }))).toEqual({
      kind: 'ignored',
      reason: 'accounts-payable/bill',
    });
  });

  it('reads Smart Event form arguments (one key=value per line)', () => {
    expect(classifyIntacctWebhook('sageInvoiceKey=36\nwebhookSecret=abc')).toEqual({
      kind: 'ar-invoice',
      sageInvoiceKey: '36',
    });
  });

  it('rejects non-JSON and objects with no key', () => {
    expect(() => classifyIntacctWebhook('not-json')).toThrowError(
      expect.objectContaining({ code: 'INTACCT_WEBHOOK_BAD_EVENT' }),
    );
    expect(() => classifyIntacctWebhook(JSON.stringify({ hello: true }))).toThrowError(
      expect.objectContaining({ code: 'INTACCT_WEBHOOK_BAD_EVENT' }),
    );
  });
});
