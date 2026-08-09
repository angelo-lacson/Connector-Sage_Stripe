/**
 * DynamoDB implementation of core's `EventStore`.
 *
 * Layout is exactly what the port documents:
 *   PK = `windowId`, SK = `invoiceId`
 * so `listForWindow` is a Query rather than a Scan. That key choice is the whole
 * reason for the shape — a Scan would read every window ever stored to assemble
 * one week's batch.
 *
 * `record` is an unconditional `PutItem`: last writer wins, by design. The port
 * specifies that the same invoice arriving under a later event id should
 * *replace* the earlier record rather than duplicate it. To still report whether
 * the record was new — which is what distinguishes a fresh event from a flood of
 * Stripe redeliveries — we ask DynamoDB for the overwritten item with
 * `ReturnValues: ALL_OLD` and treat its absence as "new". One round trip, no
 * read-before-write race.
 *
 * `receivedAt` is written for operators, never read by logic; the port has no
 * clock and this adapter supplies one. `expiresAt` is a TTL attribute, left
 * unset until finance confirms how long raw Stripe payloads may be retained —
 * enable the TTL on the table and set it here at that point.
 */

import type { EventStore, StoredInvoiceEvent } from '@stripe-sage/core';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';

export interface DynamoEventStoreOptions {
  readonly tableName: string;
  readonly client?: DynamoDBDocumentClient;
  /** Injected for tests; defaults to wall clock. */
  readonly now?: () => Date;
}

interface EventItem {
  readonly windowId: string;
  readonly invoiceId: string;
  readonly eventId: string;
  readonly invoice: unknown;
  readonly receivedAt: string;
}

export class DynamoEventStore implements EventStore {
  private readonly doc: DynamoDBDocumentClient;
  private readonly table: string;
  private readonly now: () => Date;

  constructor(opts: DynamoEventStoreOptions) {
    this.table = opts.tableName;
    this.doc = opts.client ?? DynamoDBDocumentClient.from(new DynamoDBClient({}));
    this.now = opts.now ?? ((): Date => new Date());
  }

  async record(event: StoredInvoiceEvent): Promise<boolean> {
    const item: EventItem = {
      windowId: event.windowId,
      invoiceId: event.invoiceId,
      eventId: event.eventId,
      invoice: event.invoice,
      receivedAt: this.now().toISOString(),
    };

    const result = await this.doc.send(
      new PutCommand({ TableName: this.table, Item: item, ReturnValues: 'ALL_OLD' }),
    );
    return result.Attributes === undefined;
  }

  async listForWindow(windowId: string): Promise<StoredInvoiceEvent[]> {
    const events: StoredInvoiceEvent[] = [];
    let startKey: Record<string, unknown> | undefined;

    // Paginate: a busy week can exceed DynamoDB's 1 MB page, and silently
    // returning a partial batch would post an incomplete journal entry.
    do {
      const page = await this.doc.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: 'windowId = :w',
          ExpressionAttributeValues: { ':w': windowId },
          ...(startKey !== undefined ? { ExclusiveStartKey: startKey } : {}),
        }),
      );
      for (const raw of page.Items ?? []) {
        const item = raw as unknown as EventItem;
        events.push({
          eventId: item.eventId,
          invoiceId: item.invoiceId,
          windowId: item.windowId,
          invoice: item.invoice as StoredInvoiceEvent['invoice'],
        });
      }
      startKey = page.LastEvaluatedKey;
    } while (startKey !== undefined);

    return events;
  }
}
