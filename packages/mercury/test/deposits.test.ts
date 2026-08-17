import { describe, expect, it } from 'vitest';

import { MercuryClient } from '../src/client.js';
import { mercuryAmountToCents, postedDateUtc, toMercuryDeposit } from '../src/deposits.js';

describe('Mercury deposits', () => {
  it('maps a sent credit to cents and UTC posted date', () => {
    expect(
      toMercuryDeposit({
        id: 'tx-1',
        amount: 20.99,
        status: 'sent',
        postedAt: '2026-08-16T21:23:13.808243Z',
        counterpartyName: 'Venmo',
      }),
    ).toEqual({
      depositId: 'tx-1',
      amountCents: 2099,
      postedDate: '2026-08-16',
      counterparty: 'Venmo',
    });
    expect(mercuryAmountToCents(1000000)).toBe(100000000);
    expect(postedDateUtc('0001-01-01T00:00:00Z')).toBeUndefined();
  });

  it('skips debits, failed rows, and empty ids; keeps pending credits', () => {
    expect(toMercuryDeposit({ id: 'tx', amount: -10, status: 'sent', postedAt: '2026-08-16T00:00:00Z' })).toBeUndefined();
    expect(toMercuryDeposit({ id: 'tx', amount: 17, status: 'failed', postedAt: '2026-08-16T00:00:00Z' })).toBeUndefined();
    expect(toMercuryDeposit({ amount: 17, status: 'sent', postedAt: '2026-08-16T00:00:00Z' })).toBeUndefined();
    expect(
      toMercuryDeposit({
        id: 'tx-pending',
        amount: 100,
        status: 'pending',
        createdAt: '2026-08-17T09:29:22.732951Z',
        counterpartyName: 'Fake P. Erson',
      }),
    ).toEqual({
      depositId: 'tx-pending',
      amountCents: 10000,
      postedDate: '2026-08-17',
      counterparty: 'Fake P. Erson',
    });
  });
});

describe('MercuryClient', () => {
  it('pages transactions and does not put the token in the URL', async () => {
    const calls: string[] = [];
    const impl = ((url: string | URL | Request) => {
      calls.push(String(url));
      const u = new URL(String(url));
      const offset = Number(u.searchParams.get('offset') ?? '0');
      const rows = offset === 0 ? [{ id: 'a' }, { id: 'b' }] : [{ id: 'c' }];
      return Promise.resolve(new Response(JSON.stringify({ transactions: rows }), { status: 200 }));
    }) as typeof fetch;
    const client = new MercuryClient({
      baseUrl: 'https://api-sandbox.mercury.com/api/v1',
      token: 'secret-token:test',
      fetchImpl: impl,
    });
    const rows = await client.listTransactions({ accountId: 'acct-1', limit: 2, start: '2026-08-01' });
    expect(rows).toHaveLength(3);
    expect(calls[0]).toContain('/account/acct-1/transactions?');
    expect(calls.join('')).not.toContain('secret-token');
  });
});
