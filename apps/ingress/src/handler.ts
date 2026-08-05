/**
 * Webhook Lambda. Verifies that a request really came from Stripe, works out
 * which batch window the invoice belongs to, and puts it on the queue.
 *
 * It deliberately does no accounting work. Stripe expects a response in
 * seconds and retries anything that is slow or non-2xx, so anything that could
 * be slow or could fail transiently belongs in the worker, behind a queue with
 * a dead-letter queue. Same split as `AI-Call-Logger-EventDriven`.
 *
 * Response codes are chosen for how Stripe reacts to them:
 *
 * - `202` accepted and queued.
 * - `200` verified but not an event we act on. Still a success, because a 4xx
 *   would make Stripe retry an event we will never want.
 * - `401` signature verification failed. Stripe retries, which is right: a
 *   rotated endpoint secret is a real, recoverable misconfiguration.
 * - `400` genuinely malformed body. Retrying identical bytes cannot help, and
 *   Stripe stops after its schedule rather than looping forever.
 * - `500` our fault — queue unreachable, config missing. Stripe retries.
 *
 * The signature is computed over the **raw** body. API Gateway may deliver it
 * base64-encoded, so decoding has to happen before verification and the parsed
 * object must never be re-serialised first: re-serialising changes the bytes and
 * every signature would fail.
 */

import { invoiceDateOfUtc, windowFor } from '@stripe-sage/core';
import { log, loadSecrets, QueuePublisher, require_ } from '@stripe-sage/aws';
import { classifyStripeEvent, verifyStripeSignature, WebhookError } from '@stripe-sage/stripe';

interface ApiGatewayEvent {
  readonly headers?: Record<string, string | undefined>;
  readonly body?: string | null;
  readonly isBase64Encoded?: boolean;
}

interface ApiGatewayResult {
  readonly statusCode: number;
  readonly headers: Record<string, string>;
  readonly body: string;
}

function reply(statusCode: number, body: Record<string, unknown>): ApiGatewayResult {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

/** Header lookup is case-insensitive; API Gateway does not guarantee casing. */
function header(event: ApiGatewayEvent, name: string): string {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(event.headers ?? {})) {
    if (key.toLowerCase() === target) return value ?? '';
  }
  return '';
}

function rawBody(event: ApiGatewayEvent): string {
  const body = event.body ?? '';
  return event.isBase64Encoded === true ? Buffer.from(body, 'base64').toString('utf8') : body;
}

let publisher: QueuePublisher | undefined;

export async function handler(event: ApiGatewayEvent): Promise<ApiGatewayResult> {
  try {
    const secrets = await loadSecrets();
    const body = rawBody(event);

    verifyStripeSignature({
      payload: body,
      signatureHeader: header(event, 'stripe-signature'),
      secret: require_(secrets, 'STRIPE_WEBHOOK_SECRET'),
      nowEpochSeconds: Math.floor(Date.now() / 1000),
    });

    const decision = classifyStripeEvent(body);
    if (decision.kind === 'ignored') {
      log.info('webhook_ignored', { eventId: decision.eventId, eventType: decision.eventType });
      return reply(200, { accepted: true, acted: false, eventType: decision.eventType });
    }

    // Window is assigned here, at ingest, so a late event lands in the window it
    // belongs to. This must use the same date rule as the normalizer; if it ever
    // drifts, the orchestrator's window guard rejects the batch rather than
    // posting into the wrong period.
    const windowId = windowFor(invoiceDateOfUtc(decision.invoice.created)).id;

    publisher ??= new QueuePublisher();
    const messageId = await publisher.enqueue({
      mode: 'invoice',
      eventId: decision.eventId,
      invoiceId: decision.invoice.id,
      windowId,
      invoice: decision.invoice,
    });

    log.info('webhook_enqueued', {
      eventId: decision.eventId,
      invoiceId: decision.invoice.id,
      windowId,
      sqsMessageId: messageId,
    });
    return reply(202, { accepted: true, acted: true, windowId });
  } catch (error) {
    if (error instanceof WebhookError) {
      // Body and signature are deliberately not logged: the body is customer
      // financial data and the signature is a shared-secret artefact.
      if (error.code === 'WEBHOOK_BAD_EVENT') {
        log.warn('webhook_malformed', { code: error.code, message: error.message });
        return reply(400, { accepted: false, error: 'Malformed event' });
      }
      log.warn('webhook_rejected', { code: error.code });
      return reply(401, { accepted: false, error: 'Unauthorized' });
    }

    log.error('webhook_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return reply(500, { accepted: false, error: 'Internal processing error' });
  }
}
