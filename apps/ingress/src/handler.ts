/**
 * Webhook Lambda. Verifies the caller, classifies the event, and queues work.
 * No accounting happens here — Stripe and Intacct both retry slow or non-2xx
 * responses, so anything that talks to Sage or Stripe belongs on the worker.
 *
 * Routes:
 * - `POST /stripe/webhook` — invoice.finalized → queue `mode: invoice`;
 *   PRD recorded types → queue `mode: stripe-event` (store only)
 * - `POST /intacct/webhook` — posted AR invoice → queue `mode: sage-to-stripe`
 *
 * Response codes (both providers retry on 5xx / some 4xx):
 * - `202` accepted and queued.
 * - `200` verified but not an event we act on (do not retry forever).
 * - `401` shared-secret / signature failed.
 * - `400` malformed body. Retrying identical bytes cannot help.
 * - `500` our fault — queue unreachable, config missing.
 *
 * Stripe signatures are computed over the **raw** body. API Gateway may deliver
 * it base64-encoded, so decoding happens before verification.
 */

import { invoiceDateOfUtc, windowFor } from '@stripe-sage/core';
import { log, loadSecrets, QueuePublisher, require_, type SecretBag } from '@stripe-sage/aws';
import { classifyStripeEvent, verifyStripeSignature, WebhookError } from '@stripe-sage/stripe';
import {
  classifyIntacctWebhookFields,
  IntacctWebhookError,
  parseIntacctWebhookBody,
  presentedIntacctWebhookSecret,
  verifyIntacctWebhookSecret,
} from '@stripe-sage/intacct';

interface ApiGatewayEvent {
  readonly rawPath?: string;
  readonly requestContext?: { readonly http?: { readonly path?: string } };
  readonly headers?: Record<string, string | undefined>;
  readonly queryStringParameters?: Record<string, string | undefined>;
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

function requestPath(event: ApiGatewayEvent): string {
  return event.rawPath ?? event.requestContext?.http?.path ?? '/stripe/webhook';
}

let publisher: QueuePublisher | undefined;

export async function handler(event: ApiGatewayEvent): Promise<ApiGatewayResult> {
  try {
    const secrets = await loadSecrets();
    const body = rawBody(event);
    const path = requestPath(event);

    if (path.includes('/intacct/webhook')) {
      return await handleIntacct(event, secrets, body);
    }
    return await handleStripe(event, secrets, body);
  } catch (error) {
    if (error instanceof WebhookError) {
      if (error.code === 'WEBHOOK_BAD_EVENT') {
        log.warn('webhook_malformed', { code: error.code, message: error.message });
        return reply(400, { accepted: false, error: 'Malformed event' });
      }
      log.warn('webhook_rejected', { code: error.code });
      return reply(401, { accepted: false, error: 'Unauthorized' });
    }
    if (error instanceof IntacctWebhookError) {
      if (error.code === 'INTACCT_WEBHOOK_BAD_EVENT') {
        log.warn('intacct_webhook_malformed', { code: error.code, message: error.message });
        return reply(400, { accepted: false, error: 'Malformed event' });
      }
      log.warn('intacct_webhook_rejected', { code: error.code });
      return reply(401, { accepted: false, error: 'Unauthorized' });
    }

    log.error('webhook_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return reply(500, { accepted: false, error: 'Internal processing error' });
  }
}

async function handleStripe(
  event: ApiGatewayEvent,
  secrets: SecretBag,
  body: string,
): Promise<ApiGatewayResult> {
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

  publisher ??= new QueuePublisher();

  if (decision.kind === 'record') {
    const messageId = await publisher.enqueue({
      mode: 'stripe-event',
      eventId: decision.eventId,
      eventType: decision.eventType,
      objectId: decision.objectId,
      object: decision.object,
    });
    log.info('stripe_event_enqueued', {
      eventId: decision.eventId,
      eventType: decision.eventType,
      objectId: decision.objectId,
      sqsMessageId: messageId,
    });
    return reply(202, {
      accepted: true,
      acted: true,
      recorded: true,
      eventType: decision.eventType,
      objectId: decision.objectId,
    });
  }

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
}

async function handleIntacct(
  event: ApiGatewayEvent,
  secrets: SecretBag,
  body: string,
): Promise<ApiGatewayResult> {
  const fields = parseIntacctWebhookBody(body);
  verifyIntacctWebhookSecret(
    presentedIntacctWebhookSecret({
      headers: event.headers ?? {},
      query: event.queryStringParameters ?? {},
      bodyFields: fields,
    }),
    require_(secrets, 'INTACCT_WEBHOOK_SECRET'),
  );

  const decision = classifyIntacctWebhookFields(fields);
  if (decision.kind === 'ignored') {
    log.info('intacct_webhook_ignored', { reason: decision.reason });
    return reply(200, { accepted: true, acted: false });
  }

  publisher ??= new QueuePublisher();
  const messageId = await publisher.enqueue({
    mode: 'sage-to-stripe',
    sageInvoiceKey: decision.sageInvoiceKey,
  });

  log.info('intacct_webhook_enqueued', {
    sageInvoiceKey: decision.sageInvoiceKey,
    sqsMessageId: messageId,
  });
  return reply(202, { accepted: true, acted: true, sageInvoiceKey: decision.sageInvoiceKey });
}
