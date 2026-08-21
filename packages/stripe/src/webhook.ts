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
 * Event choice: `invoice.finalized` still posts the AR journal. The other PRD
 * types (`invoice.paid`, charges, payouts, customers, reporting) are recorded
 * for the dashboard and later builders — they must not be `ignored`, or Stripe
 * 200s and the event never lands in Dynamo.
 *
 * Note the deliberate asymmetry with Q1: the *trigger* is finalization, but the
 * *invoice date* written to the JE is `invoice.created` (finance's answer, 30 Jul).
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

/** PRD §8.1.1 / §8.1.6 — persist these; do not post a JE from them yet. */
export const RECORDED_STRIPE_EVENT_TYPES = [
  'invoice.paid',
  'charge.succeeded',
  'charge.refunded',
  'charge.failed',
  'invoice.payment_failed',
  // Terminal states that arrive *after* the invoice is already in Sage.
  // Under `on_finalized` the receivable posts at finalize, so the status rule
  // that keeps voided invoices out of the initial post cannot help here — by
  // the time either of these fires, the Sage invoice exists. Recorded so they
  // surface for an operator; neither posts anything until finance rules on the
  // treatment. They are not the same event: a void cancels the receivable,
  // while uncollectible keeps it and writes it off as bad debt.
  'invoice.voided',
  'invoice.marked_uncollectible',
  'payout.paid',
  'customer.created',
  'customer.updated',
  'reporting.report_run.succeeded',
] as const;

export type RecordedStripeEventType = (typeof RECORDED_STRIPE_EVENT_TYPES)[number];

const RECORDED = new Set<string>(RECORDED_STRIPE_EVENT_TYPES);

export type StripeEventDecision =
  | {
      readonly kind: 'ar-invoice';
      readonly eventId: string;
      readonly eventType: 'invoice.finalized';
      readonly invoice: StripeInvoice;
    }
  | {
      readonly kind: 'record';
      readonly eventId: string;
      readonly eventType: RecordedStripeEventType;
      readonly objectId: string;
      readonly object: Record<string, unknown>;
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

  const object = event.data?.object;
  if (event.type === 'invoice.finalized') {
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

  if (RECORDED.has(event.type)) {
    if (typeof object !== 'object' || object === null) {
      throw new WebhookError('WEBHOOK_BAD_EVENT', `${event.id}: ${event.type} without data.object`);
    }
    const record = object as Record<string, unknown>;
    const rawId = record['id'];
    const objectId = typeof rawId === 'string' && rawId !== '' ? rawId : event.id;
    return {
      kind: 'record',
      eventId: event.id,
      eventType: event.type as RecordedStripeEventType,
      objectId,
      object: record,
    };
  }

  return { kind: 'ignored', eventId: event.id, eventType: event.type };
}
