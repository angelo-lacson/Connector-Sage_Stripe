/**
 * Activity / balance-control assembly for the worker.
 *
 * Prefers a stored itemized ReportRun CSV for the window. If Reporting data
 * is not available yet (Stripe prepares it twice a day; a given UTC day is
 * often missing until the next 11:59 UTC), fall back to stored
 * charge.succeeded / charge.refunded plus the balance transaction fee.
 */

import {
  BALANCE_SUMMARY_REPORT_TYPE,
  ITEMIZED_REPORT_TYPE,
  invoiceDateOfUtc,
  parseBalanceSummaryCsv,
  parseItemizedActivityCsv,
  settlementsFromCharges,
  withoutActivityCustomers,
  windowFor,
  type ActivitySettlementInput,
  type BalanceSummary,
  type BatchWindow,
  type ChargeActivitySource,
  type EventStore,
} from '@stripe-sage/core';
import type { BalanceTransaction, StripeReportingClient } from '@stripe-sage/stripe';

export function reportStoreWindow(windowId: string): string {
  return `report:${windowId}`;
}

export function utcInterval(window: BatchWindow): { readonly start: number; readonly end: number } {
  const start = Date.parse(`${window.start}T00:00:00.000Z`) / 1000;
  const end = Date.parse(`${window.end}T00:00:00.000Z`) / 1000 + 24 * 60 * 60;
  return { start, end };
}

/**
 * Stripe test/sandbox accounts often cannot run a report for days before the
 * account existed. Retry the same window with Stripe's earliest timestamp.
 */
export function clampReportInterval(
  requested: { readonly start: number; readonly end: number },
  errorBody: string,
): { readonly start: number; readonly end: number } | undefined {
  const match = /only available starting at (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC/.exec(errorBody);
  if (match === null) return undefined;
  const start = Date.parse(`${match[1]}T${match[2]}.000Z`) / 1000;
  if (!Number.isFinite(start) || start >= requested.end) return undefined;
  return { start, end: requested.end };
}

/** Stripe report intervals cannot include the in-progress UTC day. */
export function completedReportInterval(
  requested: { readonly start: number; readonly end: number },
  nowEpochSeconds = Math.floor(Date.now() / 1000),
): { readonly start: number; readonly end: number } | undefined {
  const startOfTodayUtc = Math.floor(nowEpochSeconds / 86_400) * 86_400;
  const end = Math.min(requested.end, startOfTodayUtc);
  if (end <= requested.start) return undefined;
  return { start: requested.start, end };
}

export function windowFromReportInterval(intervalStart: number): BatchWindow {
  return windowFor(invoiceDateOfUtc(intervalStart));
}

export async function loadStoredCsv(
  store: EventStore,
  windowId: string,
  reportType: string,
): Promise<string | undefined> {
  const rows = await store.listForWindow(reportStoreWindow(windowId));
  const match = rows.find((row) => row.invoiceId === reportType);
  const rec = match?.invoice as unknown as Record<string, unknown> | undefined;
  const csv = rec?.['csv'];
  return typeof csv === 'string' && csv.trim() !== '' ? csv : undefined;
}

export async function settlementsForWindow(
  store: EventStore,
  window: BatchWindow,
  reporting: StripeReportingClient | undefined,
  excludedCustomerIds: ReadonlySet<string> = new Set(),
): Promise<{ settlements: ActivitySettlementInput[]; source: 'itemized-report' | 'charge-fallback' }> {
  const csv = await loadStoredCsv(store, window.id, ITEMIZED_REPORT_TYPE);
  const raw =
    csv !== undefined
      ? parseItemizedActivityCsv(csv)
      : await chargeFallback(store, window, reporting);
  return {
    settlements: withoutActivityCustomers(raw, excludedCustomerIds),
    source: csv !== undefined ? 'itemized-report' : 'charge-fallback',
  };
}

export async function summaryForWindow(
  store: EventStore,
  window: BatchWindow,
): Promise<BalanceSummary | undefined> {
  const csv = await loadStoredCsv(store, window.id, BALANCE_SUMMARY_REPORT_TYPE);
  if (csv === undefined) return undefined;
  return parseBalanceSummaryCsv(csv);
}

async function chargeFallback(
  store: EventStore,
  window: BatchWindow,
  reporting: StripeReportingClient | undefined,
): Promise<ActivitySettlementInput[]> {
  const succeeded = await store.listForWindow('stripe:charge.succeeded');
  const refunded = await store.listForWindow('stripe:charge.refunded');
  const sources: ChargeActivitySource[] = [];

  for (const row of succeeded) {
    const source = await chargeSource(row.invoice as unknown as Record<string, unknown>, 'charge.succeeded', window, reporting);
    if (source !== undefined) sources.push(source);
  }
  for (const row of refunded) {
    const source = await chargeSource(row.invoice as unknown as Record<string, unknown>, 'charge.refunded', window, reporting);
    if (source !== undefined) sources.push(source);
  }
  return settlementsFromCharges(sources);
}

async function chargeSource(
  object: Record<string, unknown>,
  eventType: ChargeActivitySource['eventType'],
  window: BatchWindow,
  reporting: StripeReportingClient | undefined,
): Promise<ChargeActivitySource | undefined> {
  const created = typeof object['created'] === 'number' ? object['created'] : undefined;
  if (created === undefined) return undefined;
  const createdDate = invoiceDateOfUtc(created);
  if (windowFor(createdDate).id !== window.id) return undefined;

  const id = typeof object['id'] === 'string' ? object['id'] : '';
  if (id === '') return undefined;

  const customerId = customerIdOf(object['customer']);
  const customerName = typeof object['billing_details'] === 'object' && object['billing_details'] !== null
    ? String((object['billing_details'] as { name?: unknown }).name ?? '')
    : '';

  if (eventType === 'charge.succeeded') {
    const grossCents = typeof object['amount'] === 'number' ? object['amount'] : 0;
    const bt = await resolveBt(object['balance_transaction'], reporting);
    if (bt === undefined) return undefined;
    return {
      id,
      eventType,
      created,
      customerId,
      customerName,
      grossCents,
      feeCents: bt.fee,
      balanceTransactionId: bt.id,
      createdDate,
    };
  }

  const refund = latestRefund(object);
  const grossCents = refund !== undefined
    ? -(typeof refund['amount'] === 'number' ? refund['amount'] : 0)
    : -(typeof object['amount_refunded'] === 'number' ? object['amount_refunded'] : 0);
  const btRaw = refund?.['balance_transaction'] ?? object['balance_transaction'];
  const bt = await resolveBt(btRaw, reporting);
  if (bt === undefined) return undefined;
  return {
    id,
    eventType,
    created,
    customerId,
    customerName,
    grossCents,
    feeCents: bt.fee,
    balanceTransactionId: bt.id,
    createdDate,
  };
}

function customerIdOf(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'object' && raw !== null && typeof (raw as { id?: unknown }).id === 'string') {
    return (raw as { id: string }).id;
  }
  return '';
}

function latestRefund(object: Record<string, unknown>): Record<string, unknown> | undefined {
  const refunds = object['refunds'];
  if (typeof refunds !== 'object' || refunds === null) return undefined;
  const data = (refunds as { data?: unknown }).data;
  if (!Array.isArray(data) || data.length === 0) return undefined;
  const last = data[data.length - 1];
  if (typeof last !== 'object' || last === null) return undefined;
  return last as Record<string, unknown>;
}

async function resolveBt(
  raw: unknown,
  reporting: StripeReportingClient | undefined,
): Promise<BalanceTransaction | undefined> {
  if (typeof raw === 'object' && raw !== null) {
    const rec = raw as Record<string, unknown>;
    const id = typeof rec['id'] === 'string' ? rec['id'] : '';
    const fee = typeof rec['fee'] === 'number' ? rec['fee'] : undefined;
    const amount = typeof rec['amount'] === 'number' ? rec['amount'] : 0;
    const net = typeof rec['net'] === 'number' ? rec['net'] : amount - (fee ?? 0);
    if (id !== '' && fee !== undefined) {
      return { id, amount, fee, net, currency: 'usd' };
    }
    if (id !== '' && reporting !== undefined) return reporting.getBalanceTransaction(id);
    return undefined;
  }
  if (typeof raw === 'string' && raw !== '' && reporting !== undefined) {
    return reporting.getBalanceTransaction(raw);
  }
  return undefined;
}
