/**
 * Operator-dashboard reads and mapping overlays.
 *
 * The event store and posting ledger ports stay small (ingest + idempotency).
 * The dashboard needs scans, a single-invoice get, and a place to put mappings
 * that the worker can pick up without a secret rotation / cold start. That
 * lives here, not on the ports.
 *
 * Mapping keys in the config table:
 *   itemMap      — Stripe price/product id → Sage PR-xxx
 *   customerMap  — Sage customer id → Stripe cus_*
 *   skipped      — invoice ids an operator asked not to post
 *   exceptions   — invoice id → charge_failed | unmapped_item
 *   settings     — operator overrides for a fixed allowlist of deploy settings
 *
 * An absent config row means "use the secret bag". An empty object is a
 * deliberate wipe.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import type { StripeInvoice } from '@stripe-sage/core';

/**
 * Why an invoice needs a person.
 *
 * `voided` / `uncollectible` are terminal states that arrive *after* the
 * receivable is already in Sage — under `on_finalized` the invoice posts at
 * finalize, so the status rule that keeps voided invoices out of the initial
 * post cannot help. Neither is acted on automatically: reversing is a workflow
 * operation with a closed-period rule finance has not given us, and a write-off
 * needs a bad-debt account nobody has named. They are distinct — a void cancels
 * the receivable, uncollectible keeps it and writes it off.
 */
export type OperatorExceptionKind =
  | 'charge_failed'
  | 'unmapped_item'
  /**
   * The invoice cannot be posted as it stands — inconsistent totals, or a net
   * below zero. Distinct from `unmapped_item`, which is fixed by adding a
   * mapping; this one needs somebody to look at the invoice itself.
   */
  | 'cannot_post'
  | 'voided'
  | 'uncollectible';

export interface OperatorEventRow {
  readonly windowId: string;
  readonly invoiceId: string;
  readonly eventId: string;
  readonly receivedAt?: string;
  readonly invoice: StripeInvoice;
}

export interface OperatorLedgerRow {
  readonly postingKey: string;
  readonly state: string;
  readonly windowId: string;
  readonly intacctRef?: string;
  readonly claimedAt?: string;
  readonly postedAt?: string;
}

export interface OperatorStoreOptions {
  readonly eventTable: string;
  readonly ledgerTable: string;
  readonly configTable: string;
  readonly client?: DynamoDBDocumentClient;
}

export class OperatorStore {
  private readonly doc: DynamoDBDocumentClient;
  private readonly eventTable: string;
  private readonly ledgerTable: string;
  private readonly configTable: string;

  constructor(opts: OperatorStoreOptions) {
    this.doc = opts.client ?? DynamoDBDocumentClient.from(new DynamoDBClient({}));
    this.eventTable = opts.eventTable;
    this.ledgerTable = opts.ledgerTable;
    this.configTable = opts.configTable;
  }

  async listEvents(windowId?: string): Promise<OperatorEventRow[]> {
    if (windowId !== undefined && windowId !== '') {
      return this.queryWindow(windowId);
    }
    return this.scanTable(this.eventTable, toEventRow);
  }

  async getEvent(windowId: string, invoiceId: string): Promise<OperatorEventRow | undefined> {
    const result = await this.doc.send(
      new GetCommand({
        TableName: this.eventTable,
        Key: { windowId, invoiceId },
        ConsistentRead: true,
      }),
    );
    if (result.Item === undefined) return undefined;
    return toEventRow(result.Item);
  }

  async listLedger(): Promise<OperatorLedgerRow[]> {
    return this.scanTable(this.ledgerTable, toLedgerRow);
  }

  /**
   * Operator overrides for deploy settings. Absent row means "use what was
   * deployed"; an empty object means "the operator cleared every override".
   *
   * Deliberately a plain string map rather than a typed object: the worker
   * validates each value with the same parser the deploy path uses, so an
   * override cannot get past the checks a deploy parameter would face.
   */
  async getSettings(): Promise<Readonly<Record<string, string>> | undefined> {
    const value = await this.getConfig('settings');
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== null && v !== undefined) out[k] = String(v);
    }
    return out;
  }

  async putSettings(entries: Readonly<Record<string, string>>): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.configTable,
        Item: { configKey: 'settings', value: entries, updatedAt: new Date().toISOString() },
      }),
    );
  }

  async getMap(key: 'itemMap' | 'customerMap'): Promise<ReadonlyMap<string, string> | undefined> {
    const raw = await this.getConfig(key);
    if (raw === undefined) return undefined;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return new Map();
    return new Map(Object.entries(raw as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
  }

  async putMap(key: 'itemMap' | 'customerMap', entries: Readonly<Record<string, string>>): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.configTable,
        Item: { configKey: key, value: entries, updatedAt: new Date().toISOString() },
      }),
    );
  }

  async getSkipped(): Promise<readonly string[]> {
    const raw = await this.getConfig('skipped');
    if (raw === undefined || typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [];
    const ids = (raw as { invoiceIds?: unknown }).invoiceIds;
    return Array.isArray(ids) ? ids.map((id) => String(id)).filter((id) => id !== '') : [];
  }

  async putSkipped(invoiceIds: readonly string[]): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.configTable,
        Item: {
          configKey: 'skipped',
          value: { invoiceIds: [...new Set(invoiceIds)] },
          updatedAt: new Date().toISOString(),
        },
      }),
    );
  }

  async getExceptions(): Promise<Readonly<Record<string, OperatorExceptionKind>>> {
    const raw = await this.getConfig('exceptions');
    if (raw === undefined || typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return {};
    }
    const out: Record<string, OperatorExceptionKind> = {};
    for (const [id, kind] of Object.entries(raw as Record<string, unknown>)) {
      if (id !== '' && (kind === 'charge_failed' || kind === 'unmapped_item')) out[id] = kind;
    }
    return out;
  }

  async setException(invoiceId: string, kind: OperatorExceptionKind): Promise<void> {
    if (invoiceId === '') return;
    const current = { ...(await this.getExceptions()) };
    current[invoiceId] = kind;
    await this.putExceptions(current);
  }

  async clearException(invoiceId: string): Promise<void> {
    if (invoiceId === '') return;
    const current = { ...(await this.getExceptions()) };
    if (!(invoiceId in current)) return;
    delete current[invoiceId];
    await this.putExceptions(current);
  }

  private async putExceptions(entries: Readonly<Record<string, OperatorExceptionKind>>): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.configTable,
        Item: { configKey: 'exceptions', value: entries, updatedAt: new Date().toISOString() },
      }),
    );
  }

  private async getConfig(key: string): Promise<unknown> {
    const result = await this.doc.send(
      new GetCommand({ TableName: this.configTable, Key: { configKey: key }, ConsistentRead: true }),
    );
    return result.Item === undefined ? undefined : result.Item['value'];
  }

  private async queryWindow(windowId: string): Promise<OperatorEventRow[]> {
    const rows: OperatorEventRow[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.doc.send(
        new QueryCommand({
          TableName: this.eventTable,
          KeyConditionExpression: 'windowId = :w',
          ExpressionAttributeValues: { ':w': windowId },
          ...(startKey !== undefined ? { ExclusiveStartKey: startKey } : {}),
        }),
      );
      for (const item of page.Items ?? []) {
        const row = toEventRow(item);
        if (row !== undefined) rows.push(row);
      }
      startKey = page.LastEvaluatedKey;
    } while (startKey !== undefined);
    return rows;
  }

  private async scanTable<T>(table: string, map: (item: Record<string, unknown>) => T | undefined): Promise<T[]> {
    const rows: T[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.doc.send(
        new ScanCommand({
          TableName: table,
          ...(startKey !== undefined ? { ExclusiveStartKey: startKey } : {}),
        }),
      );
      for (const item of page.Items ?? []) {
        const row = map(item);
        if (row !== undefined) rows.push(row);
      }
      startKey = page.LastEvaluatedKey;
    } while (startKey !== undefined);
    return rows;
  }
}

function toEventRow(item: Record<string, unknown>): OperatorEventRow | undefined {
  const windowId = stringOf(item['windowId']);
  const invoiceId = stringOf(item['invoiceId']);
  const eventId = stringOf(item['eventId']);
  if (windowId === undefined || invoiceId === undefined || eventId === undefined) return undefined;
  const receivedAt = stringOf(item['receivedAt']);
  return {
    windowId,
    invoiceId,
    eventId,
    ...(receivedAt !== undefined ? { receivedAt } : {}),
    invoice: item['invoice'] as StripeInvoice,
  };
}

function toLedgerRow(item: Record<string, unknown>): OperatorLedgerRow | undefined {
  const postingKey = stringOf(item['postingKey']);
  const state = stringOf(item['state']);
  const windowId = stringOf(item['windowId']);
  if (postingKey === undefined || state === undefined || windowId === undefined) return undefined;
  const intacctRef = stringOf(item['intacctRef']);
  const claimedAt = stringOf(item['claimedAt']);
  const postedAt = stringOf(item['postedAt']);
  return {
    postingKey,
    state,
    windowId,
    ...(intacctRef !== undefined ? { intacctRef } : {}),
    ...(claimedAt !== undefined ? { claimedAt } : {}),
    ...(postedAt !== undefined ? { postedAt } : {}),
  };
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}
