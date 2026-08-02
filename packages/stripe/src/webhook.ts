/**
 * Stripe webhook verification and classification — the code that decides
 * whether an incoming HTTP request is (a) genuinely from Stripe and (b)
 * relevant to the AR pipeline.
 *
 * Signature scheme (Stripe-Signature header):
 *   `t=<unix seconds>,v1=<hex hmac>[,v1=<hex hmac>...]`
 * where each v1 is HMAC-SHA256(secret, `${t}.${rawBody}`). Multiple v1
 * entries occur during endpoint-secret rotation; any one matching is valid.
 * The raw body must be verified byte-for-byte as received — any reparsing or
 * re-serialization before verification breaks the HMAC.
 *
 * The clock is injected (`nowEpochSeconds`), consistent with the rest of the
 * codebase: no ambient time, so replay-tolerance edges are unit-testable.
 *
 * Event choice: the AR trigger is `invoice.finalized` — the moment an invoice
 * becomes immutable and issued. Note the deliberate asymmetry with Q1: the
 * *trigger* is finalization, but the *invoice date* written to the JE is
 * `invoice.created` (finance's answer, 30 Jul). The two usually coincide for
 * auto-advancing invoices but are distinct fields.
 *
 * Which events the endpoint actually subscribes to is Stripe-dashboard
 * configuration on the AutoHub account — blocked on AutoHub access; until
 * then everything but `invoice.finalized` is classified `ignored`, kept (not
 * dropped) in the handler so the activity/payout phases can widen the set.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

import type { StripeInvoice } from '@stripe-sage/core';

export type WebhookErrorCode =
  | 'WEBHOOK_BAD_HEADER'
  | 'WEBHOOK_STALE_TIMESTAMP'
  | 'WEBHOOK_BAD_SIGNATURE'
  | 'WEBHOOK_BAD_EVENT';

export class WebhookError extends Error {
  override readonly name = 'WebhookError';
  constructor(
    readonly code: WebhookErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface VerifySignatureArgs {
  /** The raw request body, byte-for-byte as received. */
  readonly payload: string;
  /** The `Stripe-Signature` header value. */
  readonly signatureHeader: string;
  /** The endpoint secret, `whsec_...`. */
  readonly secret: string;
  readonly nowEpochSeconds: number;
  /** Default 300s — Stripe's own recommendation. */
  readonly toleranceSeconds?: number;
}

/** Throws WebhookError unless the signature is valid and fresh. */
export function verifyStripeSignature(args: VerifySignatureArgs): void {
  const { timestamp, signatures } = parseSignatureHeader(args.signatureHeader);

  const tolerance = args.toleranceSeconds ?? 300;
  if (Math.abs(args.nowEpochSeconds - timestamp) > tolerance) {
    throw new WebhookError(
      'WEBHOOK_STALE_TIMESTAMP',
      `signature timestamp ${String(timestamp)} outside ±${String(tolerance)}s of now ${String(args.nowEpochSeconds)}`,
    );
  }

  const expected = createHmac('sha256', args.secret)
    .update(`${String(timestamp)}.${args.payload}`)
    .digest('hex');
  const expectedBuf = Buffer.from(expected, 'utf8');

  const anyMatch = signatures.some((sig) => {
    const sigBuf = Buffer.from(sig, 'utf8');
    return sigBuf.length === expectedBuf.length && timingSafeEqual(sigBuf, expectedBuf);
  });
  if (!anyMatch) {
    throw new WebhookError('WEBHOOK_BAD_SIGNATURE', 'no v1 signature matches the payload');
  }
}

function parseSignatureHeader(header: string): { timestamp: number; signatures: string[] } {
  let timestamp: number | undefined;
  const signatures: string[] = [];

  for (const element of header.split(',')) {
    const eq = element.indexOf('=');
    if (eq === -1) continue;
    const key = element.slice(0, eq).trim();
    const value = element.slice(eq + 1).trim();
    if (key === 't') timestamp = Number(value);
    if (key === 'v1') signatures.push(value);
  }

  if (timestamp === undefined || !Number.isFinite(timestamp) || signatures.length === 0) {
    throw new WebhookError('WEBHOOK_BAD_HEADER', 'missing t= or v1= in Stripe-Signature header');
  }
  return { timestamp, signatures };
}

export type StripeEventDecision =
  | {
      readonly kind: 'ar-invoice';
      readonly eventId: string;
      readonly eventType: 'invoice.finalized';
      readonly invoice: StripeInvoice;
    }
  | { readonly kind: 'ignored'; readonly eventId: string; readonly eventType: string };

/**
 * Parse a verified event body and decide what the pipeline does with it.
 * Only envelope structure is validated here — invoice *content* validation
 * (currency, amounts, item mapping) is the normalizer's job.
 */
export function classifyStripeEvent(rawBody: string): StripeEventDecision {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new WebhookError('WEBHOOK_BAD_EVENT', 'body is not valid JSON');
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new WebhookError('WEBHOOK_BAD_EVENT', 'event is not an object');
  }
  const event = parsed as { id?: unknown; type?: unknown; data?: { object?: unknown } };
  if (typeof event.id !== 'string' || typeof event.type !== 'string') {
    throw new WebhookError('WEBHOOK_BAD_EVENT', 'event lacks string id/type');
  }

  if (event.type !== 'invoice.finalized') {
    return { kind: 'ignored', eventId: event.id, eventType: event.type };
  }

  const object = event.data?.object;
  if (typeof object !== 'object' || object === null) {
    throw new WebhookError('WEBHOOK_BAD_EVENT', `${event.id}: invoice.finalized without data.object`);
  }
  return {
    kind: 'ar-invoice',
    eventId: event.id,
    eventType: 'invoice.finalized',
    invoice: object as StripeInvoice,
  };
}
