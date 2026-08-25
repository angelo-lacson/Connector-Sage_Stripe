/**
 * Minimal Intacct REST client. Everything unconfirmed about the live tenant is
 * injected: base URL and company ID arrive with the sandbox coordinates, auth
 * is a pluggable token provider (OAuth details unconfirmed), and `fetch` is
 * injectable for tests.
 *
 * Dry-run is a first-class mode, not a test hack: governance requires no live
 * writes without approval (and the sandbox is the only permitted target until
 * then), so the orchestrator can run the entire pipeline with `dryRun: true`
 * and emit the exact payloads for review.
 */

import { toJournalEntryPayload, type IntacctJournalEntryPayload, type PayloadOptions } from './payload.js';
import {
  toXmlReverseArPaymentFunction,
  toXmlReverseInvoiceFunction,
  type ReverseInput,
} from './xml-reverse.js';
import type { JournalLine, SageArInvoice } from '@stripe-sage/core';
import { AR_INVOICE_PATH, arInvoiceLineListPath, arInvoiceListPath, arInvoicePath, parseArInvoice, parseArInvoiceLines, parseArInvoiceList, withParsedLines, type ArInvoiceListQuery } from './ar-invoice.js';
import {
  AR_PAYMENT_PATH,
  arPaymentHintOf,
  toArPaymentPayload,
  type ArPaymentInput,
  type IntacctArPaymentPayload,
} from './ar-payment.js';
import {
  arInvoiceHintOf,
  toArInvoicePayload,
  type ArInvoiceCreateInput,
  type IntacctArInvoicePayload,
} from './ar-invoice-create.js';
import {
  parseXmlArPaymentResponse,
  toXmlArPaymentFunction,
  wrapXmlRequest,
  type XmlGatewayAuth,
} from './xml-ar-payment.js';

/** Auth port. Prefer `ClientCredentialsTokenProvider` for live tenants. */
export interface AccessTokenProvider {
  accessToken(): Promise<string>;
}

/** Static Bearer — tests, or emergency fallback when OAuth creds are unset. */
export class StaticTokenProvider implements AccessTokenProvider {
  constructor(private readonly token: string) {}
  accessToken(): Promise<string> {
    return Promise.resolve(this.token);
  }
}

export interface IntacctClientConfig {
  /** e.g. the sandbox tenant base, no trailing slash. Still awaited from Mohit. */
  readonly baseUrl: string;
  readonly tokenProvider: AccessTokenProvider;
  /** Build and validate everything, send nothing. */
  readonly dryRun?: boolean;
  /**
   * Payload shaping, notably the `SERVICE_PROVIDER` field name (Q3). Comes from
   * the tenant profile — without it the custom dimension is omitted, which is
   * the correct default while Q3 is unresolved.
   */
  readonly payload?: PayloadOptions;
  readonly fetchImpl?: typeof fetch;
  /**
   * XML Web Services (ARPYMT). REST v1 payments have no RECEIPTDATE (AR-0033).
   * When set, `createArPayment` posts XML instead of REST.
   */
  readonly xml?: XmlGatewayAuth;
}

export type PostJournalEntryResult =
  | { readonly posted: false; readonly payload: IntacctJournalEntryPayload }
  | {
      readonly posted: true;
      readonly payload: IntacctJournalEntryPayload;
      /** Intacct's key for the created entry, when the response carries one. */
      readonly intacctRef: string | undefined;
      readonly response: unknown;
    };

export type PostArPaymentResult =
  | { readonly posted: false; readonly payload: IntacctArPaymentPayload }
  | {
      readonly posted: true;
      readonly payload: IntacctArPaymentPayload;
      readonly intacctRef: string | undefined;
      readonly response: unknown;
    };

export type CreateArInvoiceResult =
  | { readonly posted: false; readonly payload: IntacctArInvoicePayload }
  | {
      readonly posted: true;
      readonly payload: IntacctArInvoicePayload;
      /** Intacct's record key for the new invoice — cash apply needs this. */
      readonly intacctRef: string | undefined;
      readonly response: unknown;
    };

export class IntacctHttpError extends Error {
  override readonly name = 'IntacctHttpError';
  constructor(
    readonly status: number,
    readonly body: string,
    readonly payloadHint: string = '',
  ) {
    const hint = payloadHint === '' ? '' : ` | ${payloadHint}`;
    super(`Intacct responded ${String(status)}: ${summarizeIntacctBody(body)}${hint}`);
  }
}

/** Pull nested `errorId` / `message` / `messageId` out of an Intacct REST body. */
export function summarizeIntacctBody(body: string): string {
  try {
    const parsed = JSON.parse(body) as unknown;
    const bits: string[] = [];
    collectIntacctErrors(parsed, bits);
    if (bits.length > 0) return bits.join(' | ').slice(0, 2500);
  } catch {
    // keep the raw body
  }
  return body.slice(0, 2500);
}

function collectIntacctErrors(node: unknown, out: string[]): void {
  if (Array.isArray(node)) {
    for (const item of node) collectIntacctErrors(item, out);
    return;
  }
  if (typeof node !== 'object' || node === null) return;
  const rec = node as Record<string, unknown>;
  const errorId = rec['errorId'];
  const message = rec['message'];
  const info = rec['additionalInfo'];
  const infoRec = typeof info === 'object' && info !== null ? (info as Record<string, unknown>) : undefined;
  const messageId = infoRec?.['messageId'];
  const placeholders = infoRec?.['placeholders'];
  if (typeof errorId === 'string' || typeof message === 'string') {
    const line = [
      typeof errorId === 'string' ? errorId : '',
      typeof messageId === 'string' ? messageId : '',
      typeof message === 'string' ? message : '',
      placeholders !== undefined ? JSON.stringify(placeholders) : '',
    ]
      .filter((part) => part !== '')
      .join(' ');
    if (line !== '' && !out.includes(line)) out.push(line);
  }
  for (const value of Object.values(rec)) collectIntacctErrors(value, out);
}

export function payloadHintOf(payload: IntacctJournalEntryPayload): string {
  const accounts = unique(payload.lines.map((line) => line.glAccount.id));
  const customers = unique(payload.lines.map((line) => line.dimensions.customer?.id ?? '(none)'));
  const items = unique(payload.lines.map((line) => line.dimensions.item?.id ?? '(none)'));
  return `lines=${String(payload.lines.length)} accounts=${accounts.join(',')} customers=${customers.join(',')} items=${items.join(',')}`;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

const JOURNAL_ENTRY_PATH = '/objects/general-ledger/journal-entry';

export interface ReverseResult {
  readonly posted: boolean;
  readonly envelope?: string | undefined;
  /** RECORDNO of the *reversal* document Sage created, when it returns one. */
  readonly intacctRef?: string | undefined;
  readonly response?: string | undefined;
}

export class IntacctClient {
  constructor(private readonly config: IntacctClientConfig) {}

  async postJournalEntry(lines: readonly JournalLine[]): Promise<PostJournalEntryResult> {
    const payload = toJournalEntryPayload(lines, this.config.payload ?? {});
    if (this.config.dryRun === true) {
      return { posted: false, payload };
    }

    const doFetch = this.config.fetchImpl ?? fetch;
    const token = await this.config.tokenProvider.accessToken();
    const response = await doFetch(`${this.config.baseUrl}${JOURNAL_ENTRY_PATH}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const text = await response.text();
    if (!response.ok) throw new IntacctHttpError(response.status, text, payloadHintOf(payload));

    const body: unknown = text === '' ? undefined : JSON.parse(text);
    return { posted: true, payload, intacctRef: extractRef(body), response: body };
  }

  /**
   * Create an AR invoice in the sub-ledger. Dry-run returns the payload and
   * does not POST.
   *
   * Intacct posts the GL from its own AR configuration once this lands, so a
   * tenant using this path must NOT also post the GL-AR journal for the same
   * Stripe invoice — that would book the receivable twice. The returned
   * `intacctRef` is the invoice key that cash apply later pays against.
   */
  async createArInvoice(input: ArInvoiceCreateInput): Promise<CreateArInvoiceResult> {
    const payload = toArInvoicePayload(input);
    if (this.config.dryRun === true) {
      return { posted: false, payload };
    }

    const doFetch = this.config.fetchImpl ?? fetch;
    const token = await this.config.tokenProvider.accessToken();
    const response = await doFetch(`${this.config.baseUrl}${AR_INVOICE_PATH}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const text = await response.text();
    if (!response.ok) throw new IntacctHttpError(response.status, text, arInvoiceHintOf(payload));

    const body: unknown = text === '' ? undefined : JSON.parse(text);
    return { posted: true, payload, intacctRef: extractRef(body), response: body };
  }

  /**
   * Apply cash to one AR invoice. Dry-run returns the payload and does not POST.
   * Intacct posts the GL (A1) — we do not also write GL-AR for this invoice.
   */
  async createArPayment(input: ArPaymentInput): Promise<PostArPaymentResult> {
    const payload = toArPaymentPayload(input);
    if (this.config.dryRun === true) {
      return { posted: false, payload };
    }

    const xmlAuth = this.config.xml;
    if (xmlAuth !== undefined) {
      return this.createArPaymentXml(input, payload, xmlAuth);
    }

    const doFetch = this.config.fetchImpl ?? fetch;
    const token = await this.config.tokenProvider.accessToken();
    const response = await doFetch(`${this.config.baseUrl}${AR_PAYMENT_PATH}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const text = await response.text();
    if (!response.ok) throw new IntacctHttpError(response.status, text, arPaymentHintOf(payload));

    const body: unknown = text === '' ? undefined : JSON.parse(text);
    return { posted: true, payload, intacctRef: extractRef(body), response: body };
  }

  private async createArPaymentXml(
    input: ArPaymentInput,
    payload: IntacctArPaymentPayload,
    xmlAuth: XmlGatewayAuth,
  ): Promise<PostArPaymentResult> {
    const controlId = `cash-${input.documentNumber}`.slice(0, 64);
    const envelope = wrapXmlRequest(xmlAuth, toXmlArPaymentFunction(input, controlId), controlId);
    const doFetch = this.config.fetchImpl ?? fetch;
    const response = await doFetch(xmlAuth.gatewayUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/xml' },
      body: envelope,
    });
    const text = await response.text();
    const parsed = parseXmlArPaymentResponse(text);
    if (!response.ok || !parsed.ok) {
      throw new IntacctHttpError(
        response.ok ? 422 : response.status,
        parsed.error ?? text,
        arPaymentHintOf(payload),
      );
    }
    return { posted: true, payload, intacctRef: parsed.recordNo, response: text };
  }

  /**
   * Reverse an AR invoice, or the payment applied to one.
   *
   * XML only — REST v1 has no way to move `state`. Dry-run returns the
   * envelope unsent, as every other write on this client does.
   *
   * **Order matters when both are needed**: reverse the payment, then the
   * invoice. Sage refuses to reverse an invoice that still has cash on it, and
   * the caller owns that sequencing because only it knows whether a payment
   * exists.
   */
  async reverse(
    what: 'invoice' | 'payment',
    input: ReverseInput,
  ): Promise<ReverseResult> {
    const xmlAuth = this.config.xml;
    if (xmlAuth === undefined) {
      throw new Error(
        `cannot reverse ${what} ${input.recordNo}: no XML gateway configured, and REST v1 cannot change invoice state`,
      );
    }
    const controlId = `reverse-${what}-${input.recordNo}`.slice(0, 64);
    const fn =
      what === 'invoice'
        ? toXmlReverseInvoiceFunction(input, controlId)
        : toXmlReverseArPaymentFunction(input, controlId);
    const envelope = wrapXmlRequest(xmlAuth, fn, controlId);

    if (this.config.dryRun === true) return { posted: false, envelope };

    const doFetch = this.config.fetchImpl ?? fetch;
    const response = await doFetch(xmlAuth.gatewayUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/xml' },
      body: envelope,
    });
    const text = await response.text();
    const parsed = parseXmlArPaymentResponse(text);
    if (!response.ok || !parsed.ok) {
      throw new IntacctHttpError(
        response.ok ? 422 : response.status,
        parsed.error ?? text,
        `reverse_${what === 'invoice' ? 'invoice' : 'arpayment'} key=${input.recordNo} dated ${input.dateReversed}`,
      );
    }
    return { posted: true, envelope, intacctRef: parsed.recordNo, response: text };
  }

  /**
   * Reads always hit the network, even when `dryRun` is set. Dry-run only
   * suppresses writes (journal-entry POST). Leg B needs a live Sage list to
   * build the Stripe payload for review.
   */
  async getJson(path: string): Promise<unknown> {
    const doFetch = this.config.fetchImpl ?? fetch;
    const token = await this.config.tokenProvider.accessToken();
    const response = await doFetch(`${this.config.baseUrl}${path}`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
      },
    });
    const text = await response.text();
    if (!response.ok) throw new IntacctHttpError(response.status, text);
    return text === '' ? undefined : JSON.parse(text);
  }

  async postJson(path: string, payload: unknown): Promise<unknown> {
    const doFetch = this.config.fetchImpl ?? fetch;
    const token = await this.config.tokenProvider.accessToken();
    const response = await doFetch(`${this.config.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const text = await response.text();
    if (!response.ok) throw new IntacctHttpError(response.status, text);
    return text === '' ? undefined : JSON.parse(text);
  }

  async listArInvoices(query: ArInvoiceListQuery = {}): Promise<SageArInvoice[]> {
    const body = await this.getJson(arInvoiceListPath(query));
    const invoices = parseArInvoiceList(body);
    return Promise.all(invoices.map((invoice) => this.attachLines(invoice)));
  }

  async getArInvoice(key: string): Promise<SageArInvoice> {
    // REST v1 cannot `$expand` lines (REST-1034). Header and lines share the
    // same invoice key, so fetch them together instead of waiting on the header.
    const [headerBody, linesBody] = await Promise.all([
      this.getJson(arInvoicePath(key)),
      this.getJson(arInvoiceLineListPath(key)).catch((error: unknown) => {
        if (error instanceof IntacctHttpError) return undefined;
        throw error;
      }),
    ]);
    const invoice = parseArInvoice(headerBody);
    if (invoice.lines.length > 0 || linesBody === undefined) return invoice;
    return withParsedLines(invoice, parseArInvoiceLines(linesBody));
  }

  /**
   * Echo the Stripe invoice id onto a Sage AR invoice. Default field is
   * `referenceNumber` (visible on the invoice). Posted invoices may reject
   * the patch; the worker records that as write-back failed, not a Stripe retry.
   */
  async patchArInvoice(key: string, fields: Record<string, string>): Promise<void> {
    if (this.config.dryRun === true) return;
    await this.patchJson(arInvoicePath(key), fields);
  }

  private async patchJson(path: string, fields: Record<string, string>): Promise<void> {
    const doFetch = this.config.fetchImpl ?? fetch;
    const token = await this.config.tokenProvider.accessToken();
    const response = await doFetch(`${this.config.baseUrl}${path}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(fields),
    });
    const text = await response.text();
    if (!response.ok) throw new IntacctHttpError(response.status, text);
  }

  /**
   * REST v1 cannot `$expand` lines onto the invoice. A missing or unknown
   * line object is not fatal: the header total is enough to collect.
   */
  private async attachLines(invoice: SageArInvoice): Promise<SageArInvoice> {
    if (invoice.lines.length > 0) return invoice;
    try {
      const body = await this.getJson(arInvoiceLineListPath(invoice.id));
      return withParsedLines(invoice, parseArInvoiceLines(body));
    } catch (error) {
      if (error instanceof IntacctHttpError) return invoice;
      throw error;
    }
  }
}

/**
 * Best-effort extraction of the created entry's key from the REST response
 * envelope (`ia::result`). Shape unverified until the sandbox is reachable —
 * callers must tolerate `undefined` and reconcile refs manually if absent.
 */
function extractRef(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const result = (body as Record<string, unknown>)['ia::result'];
  if (typeof result !== 'object' || result === null) return undefined;
  const key = (result as Record<string, unknown>)['key'] ?? (result as Record<string, unknown>)['id'];
  return typeof key === 'string' || typeof key === 'number' ? String(key) : undefined;
}
