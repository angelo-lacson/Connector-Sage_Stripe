/**
 * Stripe Invoices API (create + line items + finalize) over fetch.
 *
 * No Stripe SDK: this package already verifies webhooks with raw crypto, and
 * the Lambda bundle stays tiny. Form-encoded POST, `Stripe-Version` pinned to
 * the current API, `Idempotency-Key` derived from the Sage invoice id so a
 * retry cannot open a second collection.
 *
 * `collection_method: send_invoice` produces a hosted invoice URL — that is
 * the "request to collect payment". Email send is opt-in (`send: true`); the
 * default only finalizes, so a sandbox demo does not mail the customer.
 *
 * `charge_automatically` still uses `auto_advance: false` so Stripe does not
 * email or retry. After finalize we POST `/pay` (off-session) against the
 * customer's default card — otherwise `auto_advance=false` never attempts
 * collection.
 *
 * Dry-run returns the exact form bodies without touching Stripe.
 */

import type { StripeCollectionDraft, StripeCollectResult } from '@stripe-sage/core';

/** Current Stripe API version (stripe-best-practices skill, Aug 2026). */
export const STRIPE_API_VERSION = '2026-07-29.dahlia';
export const STRIPE_API_BASE = 'https://api.stripe.com';

export class StripeHttpError extends Error {
  override readonly name = 'StripeHttpError';
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Stripe responded ${String(status)}: ${body.slice(0, 500)}`);
  }
}

export interface StripeInvoiceClientConfig {
  readonly secretKey: string;
  readonly dryRun?: boolean;
  /** Default 30. Required by `send_invoice`. */
  readonly daysUntilDue?: number;
  /** Finalize only by default; set true to email the hosted invoice. */
  readonly send?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly apiBase?: string;
}

export interface StripeInvoiceCreatePayload {
  readonly invoice: Record<string, string>;
  readonly lines: readonly Record<string, string>[];
  readonly finalize: boolean;
  readonly send: boolean;
  readonly pay: boolean;
}

export class StripeInvoiceClient {
  constructor(private readonly config: StripeInvoiceClientConfig) {}

  async create(draft: StripeCollectionDraft): Promise<StripeCollectResult> {
    const collectionMethod = draft.collectionMethod === 'charge_automatically'
      ? 'charge_automatically'
      : 'send_invoice';
    const daysUntilDue = this.config.daysUntilDue ?? 30;
    const invoiceForm: Record<string, string> = {
      customer: draft.customerId,
      collection_method: collectionMethod,
      auto_advance: 'false',
      currency: draft.currency,
      description: `Sage invoice ${draft.sageInvoiceNumber}`,
      'metadata[sage_invoice_id]': draft.sageInvoiceId,
      'metadata[sage_invoice_number]': draft.sageInvoiceNumber,
      'metadata[sage_invoice_date]': draft.invoiceDate,
      'metadata[intacct_invoice_number]': draft.sageInvoiceNumber,
      'metadata[intacct_customer_id]': draft.sageCustomerId,
      ...(draft.customerName !== '' ? { 'metadata[customer_name]': draft.customerName } : {}),
      ...(collectionMethod === 'send_invoice' ? { days_until_due: String(daysUntilDue) } : {}),
    };
    const lineForms = draft.lines.map((line) => ({
      customer: draft.customerId,
      amount: String(line.amountCents),
      currency: draft.currency,
      description: line.description,
      'metadata[sage_line_id]': line.sageLineId,
    }));
    const payload: StripeInvoiceCreatePayload = {
      invoice: invoiceForm,
      lines: lineForms,
      finalize: true,
      send: this.config.send === true,
      pay: collectionMethod === 'charge_automatically',
    };

    if (this.config.dryRun === true) {
      return { created: false, payload };
    }

    const invoice = await this.postForm<{ id: string }>(
      '/v1/invoices',
      invoiceForm,
      `sage-to-stripe:${draft.sageInvoiceId}:invoice`,
    );
    const invoiceId = invoice.id;

    await Promise.all(
      draft.lines.map((line, index) => {
        const lineForm = lineForms[index];
        if (lineForm === undefined) return Promise.resolve();
        return this.postForm(
          '/v1/invoiceitems',
          { ...lineForm, invoice: invoiceId },
          `sage-to-stripe:${draft.sageInvoiceId}:line:${line.sageLineId}`,
        );
      }),
    );

    const finalized = await this.postForm<{ id: string; hosted_invoice_url?: string }>(
      `/v1/invoices/${encodeURIComponent(invoiceId)}/finalize`,
      {},
      `sage-to-stripe:${draft.sageInvoiceId}:finalize`,
    );

    if (collectionMethod === 'charge_automatically') {
      const paid = await this.postForm<{ id: string; hosted_invoice_url?: string; status?: string }>(
        `/v1/invoices/${encodeURIComponent(invoiceId)}/pay`,
        { off_session: 'true' },
        `sage-to-stripe:${draft.sageInvoiceId}:pay`,
      );
      return createdResult(paid.id, paid.hosted_invoice_url ?? finalized.hosted_invoice_url);
    }

    if (this.config.send === true) {
      const sent = await this.postForm<{ id: string; hosted_invoice_url?: string }>(
        `/v1/invoices/${encodeURIComponent(invoiceId)}/send`,
        {},
        `sage-to-stripe:${draft.sageInvoiceId}:send`,
      );
      return createdResult(sent.id, sent.hosted_invoice_url ?? finalized.hosted_invoice_url);
    }

    return createdResult(finalized.id, finalized.hosted_invoice_url);
  }

  private async postForm<T>(path: string, fields: Record<string, string>, idempotencyKey: string): Promise<T> {
    const doFetch = this.config.fetchImpl ?? fetch;
    const base = this.config.apiBase ?? STRIPE_API_BASE;
    const body = new URLSearchParams(fields).toString();
    const headers = {
      authorization: `Bearer ${this.config.secretKey}`,
      'content-type': 'application/x-www-form-urlencoded',
      'stripe-version': STRIPE_API_VERSION,
      'idempotency-key': idempotencyKey,
    };

    let text = '';
    let status = 0;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const response = await doFetch(`${base}${path}`, { method: 'POST', headers, body });
      text = await response.text();
      status = response.status;
      if (status !== 409 || !text.includes('idempotency_key_in_use')) {
        if (!response.ok) throw new StripeHttpError(status, text);
        return (text === '' ? {} : JSON.parse(text)) as T;
      }
      await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
    }
    throw new StripeHttpError(status, text);
  }
}

function createdResult(stripeInvoiceId: string, hostedInvoiceUrl: string | undefined): StripeCollectResult {
  return hostedInvoiceUrl !== undefined
    ? { created: true, stripeInvoiceId, hostedInvoiceUrl }
    : { created: true, stripeInvoiceId };
}
