import { describe, expect, it } from 'vitest';

import { OperatorStore } from '../src/operator-store.js';

type Sent = { name: string; input: Record<string, unknown> };

function fakeDoc(replies: unknown[]) {
  const sent: Sent[] = [];
  let i = 0;
  const doc = {
    send: (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      sent.push({ name: command.constructor.name, input: command.input });
      return Promise.resolve(replies[i++] ?? {});
    },
  };
  return { doc: doc as never, sent };
}

function store(doc: never): OperatorStore {
  return new OperatorStore({
    eventTable: 'events',
    ledgerTable: 'ledger',
    configTable: 'config',
    client: doc,
  });
}

describe('OperatorStore', () => {
  it('gets one event by window and invoice id', async () => {
    const { doc, sent } = fakeDoc([
      {
        Item: {
          windowId: '2026-08-W3',
          invoiceId: 'in_a',
          eventId: 'evt_a',
          receivedAt: '2026-08-14T00:00:00.000Z',
          invoice: { id: 'in_a', customer: 'cus_a', created: 1, currency: 'usd', lines: { data: [] } },
        },
      },
    ]);
    const row = await store(doc).getEvent('2026-08-W3', 'in_a');
    expect(sent[0]!.name).toBe('GetCommand');
    expect(row).toMatchObject({ invoiceId: 'in_a', eventId: 'evt_a', windowId: '2026-08-W3' });
  });

  it('treats a missing config row as undefined so secrets remain the fallback', async () => {
    const { doc } = fakeDoc([{}]);
    expect(await store(doc).getMap('itemMap')).toBeUndefined();
  });

  it('writes an item map under configKey itemMap', async () => {
    const { doc, sent } = fakeDoc([{}]);
    await store(doc).putMap('itemMap', { prod_x: 'PR-007' });
    expect(sent[0]!.input).toMatchObject({
      TableName: 'config',
      Item: { configKey: 'itemMap', value: { prod_x: 'PR-007' } },
    });
  });

  it('stores a charge_failed exception against the invoice id', async () => {
    const { doc, sent } = fakeDoc([{}, {}]);
    await store(doc).setException('in_a', 'charge_failed');
    expect(sent[1]!.input).toMatchObject({
      TableName: 'config',
      Item: { configKey: 'exceptions', value: { in_a: 'charge_failed' } },
    });
  });
});
