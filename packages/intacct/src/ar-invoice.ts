/**
 * Intacct REST → `SageArInvoice`. The object name and field layout were
 * checked against REST API v1 (`/objects/accounts-receivable/invoice`); the
 * parser still tolerates the aliases Intacct uses across OE vs AR and
 * `{ id }` vs string refs, because a missing line must not invent an amount.
 */

import type { SageArInvoice, SageArInvoiceLine } from '@stripe-sage/core';

export const AR_INVOICE_PATH = '/objects/accounts-receivable/invoice';
export const AR_INVOICE_LINE_PATH = '/objects/accounts-receivable/invoice-line';

export interface ArInvoiceListQuery {
  /** Max rows. Default 50. */
  readonly top?: number;
  /** Restrict to one Intacct key (document record). */
  readonly key?: string;
}

export function arInvoicePath(key: string): string {
  return `${AR_INVOICE_PATH}/${encodeURIComponent(key)}`;
}

export function arInvoiceListPath(query: ArInvoiceListQuery = {}): string {
  if (query.key !== undefined && query.key !== '') return arInvoicePath(query.key);
  const top = query.top ?? 50;
  // Keep the `$` unencoded — URLSearchParams turns `$top` into `%24top`, which
  // Intacct does not treat as a query option.
  return `${AR_INVOICE_PATH}?$top=${String(top)}&$orderby=${encodeURIComponent('whenCreated desc')}`;
}

/**
 * REST v1 rejects `$expand` on this object (REST-1034). Lines are a separate
 * query: `invoice.key eq '<header-key>'`.
 */
export function arInvoiceLineListPath(invoiceKey: string): string {
  const key = invoiceKey.replaceAll("'", '');
  return `${AR_INVOICE_LINE_PATH}?$filter=${encodeURIComponent(`invoice.key eq '${key}'`)}`;
}

/**
 * Unwrap `ia::result`, which is an object on get-by-key and an array on list.
 */
export function unwrapIaResult(body: unknown): unknown[] {
  if (typeof body !== 'object' || body === null) return [];
  const result = (body as Record<string, unknown>)['ia::result'] ?? body;
  if (Array.isArray(result)) return result;
  if (typeof result === 'object' && result !== null) return [result];
  return [];
}

export function parseArInvoiceList(body: unknown): SageArInvoice[] {
  return unwrapIaResult(body).flatMap((row) => {
    try {
      return [parseArInvoiceRow(row)];
    } catch {
      return [];
    }
  });
}

export function parseArInvoice(body: unknown): SageArInvoice {
  const rows = unwrapIaResult(body);
  const first = rows[0];
  if (first === undefined) {
    throw new Error('Intacct AR invoice response had no ia::result');
  }
  return parseArInvoiceRow(first);
}

export function parseArInvoiceLines(body: unknown): SageArInvoiceLine[] {
  return parseLines(unwrapIaResult(body));
}

export function withParsedLines(invoice: SageArInvoice, lines: readonly SageArInvoiceLine[]): SageArInvoice {
  if (lines.length === 0) return invoice;
  return { ...invoice, lines };
}

export function parseArInvoiceRow(raw: unknown): SageArInvoice {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('AR invoice row is not an object');
  }
  const row = raw as Record<string, unknown>;
  const id = stringOf(row['key']) ?? stringOf(row['id']);
  if (id === undefined || id === '') {
    throw new Error('AR invoice row has no key/id');
  }

  const customerId =
    refId(row['customer']) ?? refId(row['customerId']) ?? refId(row['CUSTVENDID']) ?? '';
  const customerName = customerNameOf(row['customer']);
  const number =
    stringOf(row['invoiceNumber']) ??
    stringOf(row['documentNumber']) ??
    stringOf(row['id']) ??
    id;
  const state = stringOf(row['state']) ?? stringOf(row['status']) ?? '';
  const invoiceDate =
    dateOf(row['invoiceDate']) ?? dateOf(row['txnDate']) ?? dateOf(row['GLPOSTDATE']) ?? '';
  const currency =
    stringOf(row['currency']) ??
    stringOf(row['baseCurrency']) ??
    refId(row['currency']) ??
    'USD';
  const locationId = refId(row['location']) ?? refId(row['locationId']);
  // The Stripe↔Sage link, and the loop guard's only input.
  const referenceNumber =
    stringOf(row['referenceNumber']) ?? stringOf(row['REFERENCENO']) ?? stringOf(row['PONUMBER']);
  const totalAmount = row['totalAmount'] ?? row['txnAmount'] ?? row['totalDue'];

  const invoice: SageArInvoice = {
    id,
    number,
    customerId,
    state,
    invoiceDate,
    currency,
    lines: parseLines(row['lines'] ?? row['ARINVOICEITEMS']),
    ...(locationId !== undefined ? { locationId } : {}),
    ...(customerName !== undefined ? { customerName } : {}),
    ...(referenceNumber !== undefined && referenceNumber !== '' ? { referenceNumber } : {}),
    ...(totalAmount !== undefined && totalAmount !== null
      ? { totalAmount: totalAmount as string | number }
      : {}),
  };
  return invoice;
}

function parseLines(raw: unknown): SageArInvoiceLine[] {
  const rows = unwrapLines(raw);
  return rows.map((row, index) => {
    const rec = row as Record<string, unknown>;
    const id = stringOf(rec['key']) ?? stringOf(rec['id']) ?? stringOf(rec['lineNumber']) ?? String(index + 1);
    const itemCode = refId(rec['item']) ?? refId(rec['itemId']) ?? stringOf(rec['ITEMID']);
    const description =
      stringOf(rec['description']) ?? stringOf(rec['memo']) ?? stringOf(rec['MEMO']) ?? '';
    const amount = rec['txnAmount'] ?? rec['amount'] ?? rec['TRX_AMOUNT'] ?? 0;
    const locationId = refId(rec['location']) ?? refId(rec['locationId']);
    const line: SageArInvoiceLine = {
      id,
      description,
      amount: amount as string | number,
      ...(itemCode !== undefined ? { itemCode } : {}),
      ...(locationId !== undefined ? { locationId } : {}),
    };
    return line;
  });
}

function unwrapLines(raw: unknown): unknown[] {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'object') {
    const nested = (raw as Record<string, unknown>)['ia::result'] ?? (raw as Record<string, unknown>)['data'];
    if (Array.isArray(nested)) return nested;
  }
  return [];
}

function refId(value: unknown): string | undefined {
  if (typeof value === 'string' && value !== '') return value;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'object' && value !== null) {
    const rec = value as Record<string, unknown>;
    return stringOf(rec['id']) ?? stringOf(rec['key']);
  }
  return undefined;
}

function customerNameOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const rec = value as Record<string, unknown>;
  const name = stringOf(rec['name']) ?? stringOf(rec['printAs']);
  return name !== undefined && name !== '' ? name : undefined;
}

function stringOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return undefined;
}

function dateOf(value: unknown): string | undefined {
  const raw = stringOf(value);
  if (raw === undefined) return undefined;
  // Intacct sometimes sends `2026-08-13` and sometimes `2026-08-13T00:00:00Z`.
  return raw.length >= 10 ? raw.slice(0, 10) : raw;
}
