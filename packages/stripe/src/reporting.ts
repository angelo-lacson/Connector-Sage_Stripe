/**
 * Stripe Reporting + balance transactions — fetch, no SDK.
 *
 * ReportRuns for `balance.summary.2` and `balance_change_from_activity.itemized.7`
 * (the Dashboard Balance summary / itemized activity downloads). CSV amounts
 * are major units; `customer_id` is not in the itemized default columns and
 * must be requested. Dashboard downloads do not fire
 * `reporting.report_run.succeeded` — only API runs do.
 *
 * `result.url` is downloaded with the same secret key. A live-mode key is
 * required for most report types; sandbox test keys work for test-mode data.
 */

import { StripeHttpError, STRIPE_API_BASE, STRIPE_API_VERSION } from './invoices.js';
import { ITEMIZED_COLUMNS, ITEMIZED_REPORT_TYPE } from '@stripe-sage/core';

export { ITEMIZED_REPORT_TYPE };
export const BALANCE_SUMMARY_REPORT_TYPE = 'balance.summary.2';

export interface StripeReportingClientConfig {
  readonly secretKey: string;
  readonly fetchImpl?: typeof fetch;
  readonly apiBase?: string;
}

export interface ReportRun {
  readonly id: string;
  readonly report_type: string;
  readonly status: string;
  readonly error?: string | null;
  readonly parameters?: {
    readonly interval_start?: number;
    readonly interval_end?: number;
    readonly timezone?: string;
  };
  readonly result?: { readonly url?: string; readonly id?: string } | null;
  readonly succeeded_at?: number | null;
}

export interface BalanceTransaction {
  readonly id: string;
  readonly amount: number;
  readonly fee: number;
  readonly net: number;
  readonly currency: string;
  readonly type?: string;
  readonly created?: number;
  readonly source?: string | null;
}

export interface CreateReportRunArgs {
  readonly reportType: string;
  readonly intervalStart: number;
  readonly intervalEnd: number;
  readonly timezone?: string;
  readonly columns?: readonly string[];
  readonly idempotencyKey?: string;
}

export class StripeReportingClient {
  constructor(private readonly config: StripeReportingClientConfig) {}

  async createReportRun(args: CreateReportRunArgs): Promise<ReportRun> {
    const params = new URLSearchParams();
    params.set('report_type', args.reportType);
    params.set('parameters[interval_start]', String(args.intervalStart));
    params.set('parameters[interval_end]', String(args.intervalEnd));
    params.set('parameters[timezone]', args.timezone ?? 'UTC');
    const columns = args.columns ?? (args.reportType === ITEMIZED_REPORT_TYPE ? [...ITEMIZED_COLUMNS] : undefined);
    if (columns !== undefined) {
      for (const column of columns) {
        params.append('parameters[columns][]', column);
      }
    }
    return this.request<ReportRun>(
      'POST',
      '/v1/reporting/report_runs',
      params,
      args.idempotencyKey ?? `report-run:${args.reportType}:${String(args.intervalStart)}:${String(args.intervalEnd)}`,
    );
  }

  async retrieveReportRun(id: string): Promise<ReportRun> {
    return this.request<ReportRun>('GET', `/v1/reporting/report_runs/${encodeURIComponent(id)}`);
  }

  async getBalanceTransaction(id: string): Promise<BalanceTransaction> {
    return this.request<BalanceTransaction>('GET', `/v1/balance_transactions/${encodeURIComponent(id)}`);
  }

  async downloadResult(url: string): Promise<string> {
    const doFetch = this.config.fetchImpl ?? fetch;
    const response = await doFetch(url, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${this.config.secretKey}`,
        'stripe-version': STRIPE_API_VERSION,
      },
    });
    const text = await response.text();
    if (!response.ok) throw new StripeHttpError(response.status, text);
    return text;
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    fields?: URLSearchParams,
    idempotencyKey?: string,
  ): Promise<T> {
    const doFetch = this.config.fetchImpl ?? fetch;
    const base = this.config.apiBase ?? STRIPE_API_BASE;
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.config.secretKey}`,
      'stripe-version': STRIPE_API_VERSION,
    };
    if (idempotencyKey !== undefined) headers['idempotency-key'] = idempotencyKey;
    if (method === 'POST') headers['content-type'] = 'application/x-www-form-urlencoded';

    const response = await doFetch(`${base}${path}`, {
      method,
      headers,
      ...(method === 'POST' && fields !== undefined ? { body: fields.toString() } : {}),
    });
    const text = await response.text();
    if (!response.ok) throw new StripeHttpError(response.status, text);
    return (text === '' ? {} : JSON.parse(text)) as T;
  }
}
