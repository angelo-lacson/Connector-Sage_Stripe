/**
 * JournalLine[] → Intacct REST journal-entry payload.
 *
 * Target: `POST /objects/general-ledger/journal-entry` (mapping spec §2).
 * One batch is ONE journal entry with many lines — the December reference
 * batch is a single entry with 343 lines.
 *
 * Field mapping follows the spec's CSV→REST table:
 *   DATE        → postingDate            (batch window end)
 *   DESCRIPTION → description
 *   MEMO        → lines[].memo           (the invoice date)
 *   ACCT_NO     → lines[].glAccount.id
 *   DEBIT/CREDIT→ lines[].txnType + txnAmount
 *   LOCATION_ID → lines[].dimensions.location.id
 *   GLENTRY_CUSTOMERID → lines[].dimensions.customer.id
 *   GLENTRY_ITEMID     → lines[].dimensions.item.id
 *
 * Omitted unless configured:
 * - `SERVICE_PROVIDER` — Q3 has two answers on record: free text in the company
 *   ERO posts to, absent from Emergence's. Pass `serviceProviderField` to emit
 *   it under that REST property name; omit to leave it out. The property name
 *   is itself unverified, so this stays opt-in.
 * - `REVERSEDATE` / `REFERENCE_NO` / `DOCUMENT` — empty on every reference
 *   row (Q4 pending confirmation that this holds beyond the Dec batch).
 *
 * UNVERIFIED against the live sandbox (blocked on its URL + company ID):
 * - the exact resource path and response envelope;
 * - whether `memo` accepts ISO dates or wants MM/DD/YYYY like the CSV;
 * - the spec's note that batches >50 lines need Intacct's bulk/async API —
 *   whether that applies to lines *within* one entry is unknown, so this
 *   module does no chunking yet.
 */

import { formatCents, type JournalLine } from '@stripe-sage/core';

export interface IntacctJournalEntryPayload {
  readonly glJournal: { readonly id: string };
  /** ISO YYYY-MM-DD. */
  readonly postingDate: string;
  readonly description: string;
  readonly lines: readonly IntacctJournalLinePayload[];
}

export interface IntacctJournalLinePayload {
  /** Custom dimensions emitted by name, e.g. SERVICE_PROVIDER (Q3). */
  readonly [custom: string]: unknown;
  readonly glAccount: { readonly id: string };
  readonly txnType: 'debit' | 'credit';
  /** Decimal amount, always ≥ 0; side is carried by txnType. */
  readonly txnAmount: number;
  readonly memo: string;
  readonly dimensions: {
    readonly location: { readonly id: string };
    readonly customer: { readonly id: string };
    readonly item: { readonly id: string };
  };
}

export class PayloadError extends Error {
  override readonly name = 'PayloadError';
}

export interface PayloadOptions {
  /** REST property name for the SERVICE_PROVIDER custom dimension (Q3). */
  readonly serviceProviderField?: string | undefined;
}

export function toJournalEntryPayload(
  lines: readonly JournalLine[],
  opts: PayloadOptions = {},
): IntacctJournalEntryPayload {
  if (lines.length === 0) throw new PayloadError('empty journal entry');

  const [first] = lines;
  for (const line of lines) {
    for (const [field, value] of [
      ['journal', line.journal],
      ['postingDate', line.postingDate],
      ['description', line.description],
    ] as const) {
      if (value !== first![field]) {
        throw new PayloadError(
          `line ${String(line.lineNo)}: ${field} ${JSON.stringify(value)} differs from batch value ${JSON.stringify(first![field])} — one batch must be one entry`,
        );
      }
    }
  }

  return {
    glJournal: { id: first!.journal },
    postingDate: first!.postingDate,
    description: first!.description,
    lines: lines.map((line) => toLinePayload(line, opts)),
  };
}

function toLinePayload(line: JournalLine, opts: PayloadOptions): IntacctJournalLinePayload {
  const isDebit = line.debitCents !== null;
  const cents = isDebit ? line.debitCents : line.creditCents;
  if (cents === null || cents < 0) {
    throw new PayloadError(`line ${String(line.lineNo)}: no usable amount (debit ${String(line.debitCents)}, credit ${String(line.creditCents)})`);
  }

  const serviceProvider =
    opts.serviceProviderField !== undefined && line.serviceProvider !== ''
      ? { [opts.serviceProviderField]: line.serviceProvider }
      : {};

  return {
    ...serviceProvider,
    glAccount: { id: line.accountNo },
    txnType: isDebit ? 'debit' : 'credit',
    // Integer cents → exact 2-dp decimal. Number(formatCents(...)) round-trips
    // exactly for any 2-dp value in range; float arithmetic never touches it.
    txnAmount: Number(formatCents(cents)),
    memo: line.memo,
    dimensions: {
      location: { id: line.locationId },
      customer: { id: line.customerId },
      item: { id: line.itemCode },
    },
  };
}
