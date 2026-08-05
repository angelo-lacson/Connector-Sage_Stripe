import { LedgerError, postingKey, type StripeInvoice } from '@stripe-sage/core';
import { describe, expect, it } from 'vitest';

import { DynamoEventStore } from '../src/dynamo-event-store.js';
import { DynamoPostingLedger } from '../src/dynamo-posting-ledger.js';

type Sent = { name: string; input: Record<string, unknown> };

/** A DocumentClient stand-in that records commands and replies from a script. */
function fakeDoc(replies: (((input: Record<string, unknown>) => unknown) | unknown)[]) {
  const sent: Sent[] = [];
  let i = 0;
  const doc = {
    send: (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      sent.push({ name: command.constructor.name, input: command.input });
      const reply = replies[i++] ?? {};
      const value = typeof reply === 'function' ? reply(command.input) : reply;
      return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
    },
  };
  return { doc: doc as never, sent };
}

function conditionFailure(): Error {
  const err = new Error('The conditional request failed');
  err.name = 'ConditionalCheckFailedException';
  return err;
}

const INVOICE: StripeInvoice = {
  id: 'in_a',
  customer: 'cus_a',
  created: 1_767_000_000,
  currency: 'usd',
  lines: { data: [] },
};

describe('DynamoEventStore', () => {
  it('writes to windowId/invoiceId and reports a new record', async () => {
    const { doc, sent } = fakeDoc([{}]); // no Attributes → nothing was overwritten
    const store = new DynamoEventStore({ tableName: 'events', client: doc });

    const isNew = await store.record({
      eventId: 'evt_1',
      invoiceId: 'in_a',
      windowId: '2025-12-W5',
      invoice: INVOICE,
    });

    expect(isNew).toBe(true);
    expect(sent[0]!.name).toBe('PutCommand');
    expect(sent[0]!.input).toMatchObject({
      TableName: 'events',
      ReturnValues: 'ALL_OLD',
      Item: { windowId: '2025-12-W5', invoiceId: 'in_a', eventId: 'evt_1' },
    });
  });

  it('reports false when it replaced an existing record — a Stripe redelivery', async () => {
    const { doc } = fakeDoc([{ Attributes: { eventId: 'evt_earlier' } }]);
    const store = new DynamoEventStore({ tableName: 'events', client: doc });

    expect(
      await store.record({
        eventId: 'evt_later',
        invoiceId: 'in_a',
        windowId: '2025-12-W5',
        invoice: INVOICE,
      }),
    ).toBe(false);
  });

  it('queries by window and follows pagination to the end', async () => {
    // A partial page would post an incomplete journal entry, so this matters.
    const { doc, sent } = fakeDoc([
      { Items: [{ eventId: 'e1', invoiceId: 'in_1', windowId: 'w', invoice: INVOICE }], LastEvaluatedKey: { k: 1 } },
      { Items: [{ eventId: 'e2', invoiceId: 'in_2', windowId: 'w', invoice: INVOICE }] },
    ]);
    const store = new DynamoEventStore({ tableName: 'events', client: doc });

    const events = await store.listForWindow('w');
    expect(events.map((e) => e.invoiceId)).toEqual(['in_1', 'in_2']);
    expect(sent.map((s) => s.name)).toEqual(['QueryCommand', 'QueryCommand']);
    expect(sent[0]!.input).not.toHaveProperty('ExclusiveStartKey');
    expect(sent[1]!.input['ExclusiveStartKey']).toEqual({ k: 1 });
  });
});

describe('DynamoPostingLedger', () => {
  const KEY = postingKey('GL-AR', 'in_a', 'il_1');

  it('claims with a conditional write so two workers cannot both own a line', async () => {
    const { doc, sent } = fakeDoc([{}]);
    const ledger = new DynamoPostingLedger({ tableName: 'ledger', client: doc });

    expect(await ledger.claim([KEY], '2025-12-W5')).toEqual({
      claimed: [KEY],
      alreadyPending: [],
      alreadyPosted: [],
    });
    expect(sent[0]!.input['ConditionExpression']).toBe('attribute_not_exists(postingKey)');
  });

  it('sorts a contended key into pending or posted by reading it back', async () => {
    const { doc } = fakeDoc([
      conditionFailure(),
      { Item: { postingKey: KEY, state: 'posted', windowId: 'w', intacctRef: 'IJE-1' } },
      conditionFailure(),
      { Item: { postingKey: KEY, state: 'pending', windowId: 'w' } },
    ]);
    const ledger = new DynamoPostingLedger({ tableName: 'ledger', client: doc });

    expect((await ledger.claim([KEY], 'w')).alreadyPosted).toEqual([KEY]);
    expect((await ledger.claim([KEY], 'w')).alreadyPending).toEqual([KEY]);
  });

  it('markPosted allows a retry with the same reference and refuses a different one', async () => {
    const { doc, sent } = fakeDoc([{}]);
    const ok = new DynamoPostingLedger({ tableName: 'ledger', client: doc });
    await ok.markPosted([KEY], 'IJE-1');
    expect(String(sent[0]!.input['ConditionExpression'])).toContain('intacctRef = :ref');

    const { doc: doc2 } = fakeDoc([
      conditionFailure(),
      { Item: { postingKey: KEY, state: 'posted', windowId: 'w', intacctRef: 'IJE-1' } },
    ]);
    const conflicted = new DynamoPostingLedger({ tableName: 'ledger', client: doc2 });
    await expect(conflicted.markPosted([KEY], 'IJE-999')).rejects.toMatchObject({
      name: 'LedgerError',
      code: 'LEDGER_REF_CONFLICT',
    });
  });

  it('markPosted on a key nobody claimed is an unknown-key error', async () => {
    const { doc } = fakeDoc([conditionFailure(), {}]); // no Item on read-back
    const ledger = new DynamoPostingLedger({ tableName: 'ledger', client: doc });
    await expect(ledger.markPosted([KEY], 'IJE-1')).rejects.toMatchObject({
      code: 'LEDGER_UNKNOWN_KEY',
    });
  });

  it('release deletes a pending claim but never a posted one', async () => {
    const { doc, sent } = fakeDoc([{}]);
    await new DynamoPostingLedger({ tableName: 'ledger', client: doc }).release([KEY]);
    expect(sent[0]!.name).toBe('DeleteCommand');
    expect(String(sent[0]!.input['ConditionExpression'])).toContain('#s = :pending');

    const { doc: doc2 } = fakeDoc([conditionFailure()]);
    await expect(
      new DynamoPostingLedger({ tableName: 'ledger', client: doc2 }).release([KEY]),
    ).rejects.toBeInstanceOf(LedgerError);
  });

  it('lets a real AWS error through rather than misreading it as contention', async () => {
    const boom = new Error('ProvisionedThroughputExceededException');
    boom.name = 'ProvisionedThroughputExceededException';
    const { doc } = fakeDoc([boom]);
    await expect(
      new DynamoPostingLedger({ tableName: 'ledger', client: doc }).claim([KEY], 'w'),
    ).rejects.toThrow('ProvisionedThroughput');
  });

  it('reads a record back with a consistent read', async () => {
    const { doc, sent } = fakeDoc([
      { Item: { postingKey: KEY, state: 'pending', windowId: '2025-12-W5' } },
    ]);
    const ledger = new DynamoPostingLedger({ tableName: 'ledger', client: doc });

    expect(await ledger.get(KEY)).toEqual({
      key: KEY,
      state: 'pending',
      windowId: '2025-12-W5',
    });
    // An eventually-consistent read could show a claim as absent and let a
    // second worker take it.
    expect(sent[0]!.input['ConsistentRead']).toBe(true);
  });
});
