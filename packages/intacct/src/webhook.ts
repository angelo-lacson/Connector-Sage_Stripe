/**
 * Intacct → AWS webhook edge. Sage Smart Events cannot set custom headers, so
 * the shared secret may arrive as a query param or a `webhookSecret` argument.
 * The body is not trusted for amounts — the worker re-reads the AR invoice.
 *
 * Payload shape is not standardised. We accept Smart Event form arguments
 * (`sageInvoiceKey`), JSON (`resource.key`, `ia::result.key`, `RECORDNO`).
 */

import { timingSafeEqual } from 'node:crypto';

export type IntacctWebhookErrorCode = 'INTACCT_WEBHOOK_UNAUTHORIZED' | 'INTACCT_WEBHOOK_BAD_EVENT';

export class IntacctWebhookError extends Error {
  override readonly name = 'IntacctWebhookError';
  constructor(
    readonly code: IntacctWebhookErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export type IntacctWebhookDecision =
  | { readonly kind: 'ar-invoice'; readonly sageInvoiceKey: string }
  | { readonly kind: 'ignored'; readonly reason: string };

const SECRET_HEADERS = ['x-intacct-webhook-secret', 'x-sage-webhook-secret'];
const SECRET_BODY_KEYS = ['webhookSecret', 'secret'];

export interface IntacctWebhookPresentation {
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly query?: Readonly<Record<string, string | undefined>>;
  readonly bodyFields?: Readonly<Record<string, unknown>>;
}

/** Throws unless the presented secret matches, constant-time. */
export function verifyIntacctWebhookSecret(presented: string, secret: string): void {
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(secret, 'utf8');
  if (a.length === 0 || a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new IntacctWebhookError('INTACCT_WEBHOOK_UNAUTHORIZED', 'webhook secret does not match');
  }
}

/**
 * Smart Event HTTP POST has no custom-header field. The secret may arrive as
 * `X-Intacct-Webhook-Secret`, `Authorization: Bearer`, `?secret=`, or a
 * `webhookSecret=` argument in the POST body.
 */
export function presentedIntacctWebhookSecret(src: IntacctWebhookPresentation): string {
  const fromHeader = presentedFromHeaders(src.headers ?? {});
  if (fromHeader !== '') return fromHeader;
  const fromQuery = stringOf(src.query?.['secret']) ?? stringOf(src.query?.['webhookSecret']);
  if (fromQuery !== undefined) return fromQuery;
  for (const key of SECRET_BODY_KEYS) {
    const value = stringOf(src.bodyFields?.[key]);
    if (value !== undefined) return value;
  }
  return '';
}

function presentedFromHeaders(headers: Readonly<Record<string, string | undefined>>): string {
  for (const [key, value] of Object.entries(headers)) {
    if (SECRET_HEADERS.includes(key.toLowerCase()) && value !== undefined && value !== '') {
      return value;
    }
  }
  const auth = headerValue(headers, 'authorization');
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return '';
}

function headerValue(headers: Readonly<Record<string, string | undefined>>, name: string): string {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value ?? '';
  }
  return '';
}

export function classifyIntacctWebhook(rawBody: string): IntacctWebhookDecision {
  return classifyIntacctWebhookFields(parseIntacctWebhookBody(rawBody));
}

/**
 * Smart Events post one `key=value` per line (form), not JSON. Empty Arguments
 * may send XML. REST webhooks send JSON.
 */
export function parseIntacctWebhookBody(rawBody: string): Record<string, unknown> {
  const trimmed = rawBody.trim();
  if (trimmed === '') return {};
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new IntacctWebhookError('INTACCT_WEBHOOK_BAD_EVENT', 'body is not valid JSON');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new IntacctWebhookError('INTACCT_WEBHOOK_BAD_EVENT', 'event is not an object');
    }
    return parsed as Record<string, unknown>;
  }

  const fields: Record<string, unknown> = {};
  const normalized = trimmed.replaceAll('\r', '').replaceAll('\n', '&');
  for (const part of normalized.split('&')) {
    if (part === '') continue;
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = decodeForm(part.slice(0, eq));
    const value = decodeForm(part.slice(eq + 1));
    if (key !== '') fields[key] = value;
  }
  if (Object.keys(fields).length === 0) {
    throw new IntacctWebhookError('INTACCT_WEBHOOK_BAD_EVENT', 'body is not JSON or form fields');
  }
  return fields;
}

export function classifyIntacctWebhookFields(rec: Record<string, unknown>): IntacctWebhookDecision {
  if (looksLikeNonInvoice(rec)) {
    return { kind: 'ignored', reason: objectHint(rec) };
  }

  const sageInvoiceKey = extractSageInvoiceKey(rec);
  if (sageInvoiceKey === undefined || sageInvoiceKey === '') {
    throw new IntacctWebhookError(
      'INTACCT_WEBHOOK_BAD_EVENT',
      'event has no sageInvoiceKey / RECORDNO / resource.key',
    );
  }
  return { kind: 'ar-invoice', sageInvoiceKey };
}

function decodeForm(raw: string): string {
  try {
    return decodeURIComponent(raw.trim().replaceAll('+', ' '));
  } catch {
    return raw.trim();
  }
}

function looksLikeNonInvoice(rec: Record<string, unknown>): boolean {
  const hint = objectHint(rec).toLowerCase();
  if (hint === '') return false;
  if (hint.includes('invoice')) return false;
  if (hint.includes('arinvoice')) return false;
  return hint.includes('journal') || hint.includes('vendor') || hint.includes('bill') || hint.includes('order-entry');
}

function objectHint(rec: Record<string, unknown>): string {
  for (const key of ['object', 'objectType', 'resourceType', 'eventType']) {
    const value = rec[key];
    if (typeof value === 'string') return value;
  }
  return '';
}

function extractSageInvoiceKey(rec: Record<string, unknown>): string | undefined {
  const direct =
    stringOf(rec['sageInvoiceKey']) ??
    stringOf(rec['RECORDNO']) ??
    stringOf(rec['recordNo']) ??
    stringOf(rec['recordno']);
  if (direct !== undefined) return direct;

  const resource = asRecord(rec['resource']) ?? asRecord(rec['data']);
  const nestedObject = asRecord(resource?.['object']) ?? resource;
  const fromResource =
    nestedObject !== undefined
      ? (stringOf(nestedObject['key']) ?? stringOf(nestedObject['id']) ?? stringOf(nestedObject['RECORDNO']))
      : undefined;
  if (fromResource !== undefined) return fromResource;

  const ia = asRecord(rec['ia::result']);
  if (ia !== undefined) {
    const fromIa = stringOf(ia['key']) ?? stringOf(ia['id']);
    if (fromIa !== undefined) return fromIa;
  }

  return stringOf(rec['key']);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function stringOf(value: unknown): string | undefined {
  if (typeof value === 'string' && value !== '') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}
