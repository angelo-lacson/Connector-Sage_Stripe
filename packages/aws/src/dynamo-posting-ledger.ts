/**
 * DynamoDB implementation of core's `PostingLedger` — the record of which
 * journal lines have already been posted, and therefore the thing that stops a
 * receivable being posted twice.
 *
 * Layout, as the port documents:
 *   PK = the posting key `GL-AR#<invoice>#<line>`
 *   attributes: state (pending|posted), windowId, intacctRef, claimedAt, postedAt
 *
 * Every mutation is a conditional write, because two concurrent workers must not
 * both believe they own a line:
 *
 * - `claim`      PutItem with `attribute_not_exists(postingKey)`. A
 *                ConditionalCheckFailed means somebody else holds it, so we read
 *                the row back to report whether it is pending or already posted.
 *                Per-key rather than transactional on purpose: a partially
 *                duplicate batch should post its novel lines, not fail whole.
 * - `markPosted` UpdateItem, condition `state = pending OR (state = posted AND
 *                intacctRef = :ref)`. That makes a retry with the *same* Intacct
 *                reference a no-op — recovering a crash between Intacct
 *                accepting and us recording it — while a *different* reference
 *                is refused, because that would mean the same line reached
 *                Intacct twice.
 * - `release`    DeleteItem, condition `state = pending`. A posted line can
 *                never be un-posted.
 *
 * **Lease expiry is not implemented.** The port flags it as adapter work: a
 * worker that dies between claim and post leaves a key pending forever, and
 * `claimedAt` exists so a future sweep can reclaim it. Doing that safely needs a
 * stated timeout, and inventing one for financial data is worse than leaving the
 * key stuck and visible — a stuck pending line is reported by `runArBatch` in
 * `alreadyPendingLines`, so it surfaces rather than hiding.
 */

import type { ClaimOutcome, LedgerRecord, PostingLedger } from '@stripe-sage/core';
import { LedgerError } from '@stripe-sage/core';
import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';

export interface DynamoPostingLedgerOptions {
  readonly tableName: string;
  readonly client?: DynamoDBDocumentClient;
  readonly now?: () => Date;
}

interface LedgerItem {
  readonly postingKey: string;
  readonly state: 'pending' | 'posted';
  readonly windowId: string;
  readonly intacctRef?: string;
  readonly claimedAt?: string;
  readonly postedAt?: string;
}

function isConditionFailure(error: unknown): boolean {
  return (
    error instanceof ConditionalCheckFailedException ||
    (error instanceof Error && error.name === 'ConditionalCheckFailedException')
  );
}

export class DynamoPostingLedger implements PostingLedger {
  private readonly doc: DynamoDBDocumentClient;
  private readonly table: string;
  private readonly now: () => Date;

  constructor(opts: DynamoPostingLedgerOptions) {
    this.table = opts.tableName;
    this.doc = opts.client ?? DynamoDBDocumentClient.from(new DynamoDBClient({}));
    this.now = opts.now ?? ((): Date => new Date());
  }

  async claim(keys: readonly string[], windowId: string): Promise<ClaimOutcome> {
    const claimed: string[] = [];
    const alreadyPending: string[] = [];
    const alreadyPosted: string[] = [];

    for (const key of keys) {
      try {
        await this.doc.send(
          new PutCommand({
            TableName: this.table,
            Item: {
              postingKey: key,
              state: 'pending',
              windowId,
              claimedAt: this.now().toISOString(),
            } satisfies LedgerItem,
            ConditionExpression: 'attribute_not_exists(postingKey)',
          }),
        );
        claimed.push(key);
      } catch (error) {
        if (!isConditionFailure(error)) throw error;
        // Somebody holds it. Which bucket it falls in changes what the operator
        // should do, so it is worth the extra read.
        const existing = await this.get(key);
        if (existing?.state === 'posted') alreadyPosted.push(key);
        else alreadyPending.push(key);
      }
    }

    return { claimed, alreadyPending, alreadyPosted };
  }

  async markPosted(keys: readonly string[], intacctRef: string): Promise<void> {
    for (const key of keys) {
      try {
        await this.doc.send(
          new UpdateCommand({
            TableName: this.table,
            Key: { postingKey: key },
            UpdateExpression: 'SET #s = :posted, intacctRef = :ref, postedAt = :at',
            ConditionExpression:
              'attribute_exists(postingKey) AND (#s = :pending OR (#s = :posted AND intacctRef = :ref))',
            ExpressionAttributeNames: { '#s': 'state' },
            ExpressionAttributeValues: {
              ':posted': 'posted',
              ':pending': 'pending',
              ':ref': intacctRef,
              ':at': this.now().toISOString(),
            },
          }),
        );
      } catch (error) {
        if (!isConditionFailure(error)) throw error;
        const existing = await this.get(key);
        if (existing === undefined) {
          throw new LedgerError('LEDGER_UNKNOWN_KEY', `markPosted on unclaimed key ${key}`);
        }
        throw new LedgerError(
          'LEDGER_REF_CONFLICT',
          `${key} already posted as ${existing.intacctRef ?? '(none)'}, refusing ${intacctRef}`,
        );
      }
    }
  }

  async release(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      try {
        await this.doc.send(
          new DeleteCommand({
            TableName: this.table,
            Key: { postingKey: key },
            ConditionExpression: 'attribute_not_exists(postingKey) OR #s = :pending',
            ExpressionAttributeNames: { '#s': 'state' },
            ExpressionAttributeValues: { ':pending': 'pending' },
          }),
        );
      } catch (error) {
        if (!isConditionFailure(error)) throw error;
        throw new LedgerError('LEDGER_ALREADY_POSTED', `refusing to release posted key ${key}`);
      }
    }
  }

  async get(key: string): Promise<LedgerRecord | undefined> {
    const result = await this.doc.send(
      new GetCommand({ TableName: this.table, Key: { postingKey: key }, ConsistentRead: true }),
    );
    if (result.Item === undefined) return undefined;
    const item = result.Item as unknown as LedgerItem;
    return {
      key: item.postingKey,
      state: item.state,
      windowId: item.windowId,
      ...(item.intacctRef !== undefined ? { intacctRef: item.intacctRef } : {}),
    };
  }
}
