import { describe, expect, it } from 'vitest';

import {
  ClientCredentialsTokenProvider,
  IntacctOAuthError,
  tokenProviderFromConfig,
} from '../src/oauth.js';
import { StaticTokenProvider } from '../src/client.js';

function fakeTokenFetch(handler: (url: string, init?: RequestInit) => Promise<Response>) {
  const calls: { url: string; body: string }[] = [];
  const impl = ((url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body ?? '') });
    return handler(String(url), init);
  }) as typeof fetch;
  return { impl, calls };
}

describe('ClientCredentialsTokenProvider', () => {
  it('fetches a token and reuses it until near expiry', async () => {
    let now = 1_000_000;
    const { impl, calls } = fakeTokenFetch(async () =>
      Response.json({ access_token: 'tok-1', expires_in: 3600, token_type: 'Bearer' }),
    );
    const provider = new ClientCredentialsTokenProvider({
      tokenUrl: 'https://api.example/oauth2/token',
      clientId: 'cid',
      clientSecret: 'csec',
      username: 'user@co',
      fetchImpl: impl,
      now: () => now,
      refreshSkewSeconds: 120,
    });

    expect(await provider.accessToken()).toBe('tok-1');
    expect(await provider.accessToken()).toBe('tok-1');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toContain('grant_type=client_credentials');
    expect(calls[0]!.body).toContain('username=user%40co');

    // refreshAt = 1_000_000 + (3600 - 120) = 1_003_480; valid while now < refreshAt
    now = 1_003_479;
    expect(await provider.accessToken()).toBe('tok-1');
    expect(calls).toHaveLength(1);
  });

  it('refetches after the skew window', async () => {
    let now = 1_000_000;
    let n = 0;
    const impl = ((url: string | URL | Request, init?: RequestInit) => {
      n += 1;
      return Promise.resolve(
        Response.json({ access_token: `tok-${String(n)}`, expires_in: 1000, token_type: 'Bearer' }),
      );
    }) as typeof fetch;

    const provider = new ClientCredentialsTokenProvider({
      tokenUrl: 'https://api.example/oauth2/token',
      clientId: 'cid',
      clientSecret: 'csec',
      username: 'user@co',
      fetchImpl: impl,
      now: () => now,
      refreshSkewSeconds: 100,
    });

    expect(await provider.accessToken()).toBe('tok-1');
    now = 1_000_000 + 1000 - 100 - 1; // still before refreshAt
    expect(await provider.accessToken()).toBe('tok-1');
    now = 1_000_000 + 1000 - 100; // == refreshAt → refetch
    expect(await provider.accessToken()).toBe('tok-2');
  });

  it('coalesces concurrent refreshes into one request', async () => {
    let resolveFetch!: (value: Response) => void;
    const pending = new Promise<Response>((r) => {
      resolveFetch = r;
    });
    let calls = 0;
    const impl = (() => {
      calls += 1;
      return pending;
    }) as typeof fetch;

    const provider = new ClientCredentialsTokenProvider({
      tokenUrl: 'https://api.example/oauth2/token',
      clientId: 'cid',
      clientSecret: 'csec',
      username: 'user@co',
      fetchImpl: impl,
    });

    const a = provider.accessToken();
    const b = provider.accessToken();
    resolveFetch!(Response.json({ access_token: 'shared', expires_in: 21600 }));
    expect(await Promise.all([a, b])).toEqual(['shared', 'shared']);
    expect(calls).toBe(1);
  });

  it('throws IntacctOAuthError on HTTP failure', async () => {
    const impl = (() =>
      Promise.resolve(new Response('{"error":"invalid_client"}', { status: 400 }))) as typeof fetch;
    const provider = new ClientCredentialsTokenProvider({
      tokenUrl: 'https://api.example/oauth2/token',
      clientId: 'cid',
      clientSecret: 'bad',
      username: 'user@co',
      fetchImpl: impl,
    });
    await expect(provider.accessToken()).rejects.toBeInstanceOf(IntacctOAuthError);
  });
});

describe('tokenProviderFromConfig', () => {
  it('returns ClientCredentialsTokenProvider when OAuth fields are set', () => {
    const p = tokenProviderFromConfig({
      baseUrl: 'https://api.intacct.com/ia/api/v1',
      clientId: 'cid.app.sage.com',
      clientSecret: 'secret',
      username: 'u@co',
    });
    expect(p).toBeInstanceOf(ClientCredentialsTokenProvider);
  });

  it('falls back to StaticTokenProvider when OAuth fields are missing', () => {
    const p = tokenProviderFromConfig({
      baseUrl: 'https://api.intacct.com/ia/api/v1',
      staticAccessToken: 'hand-pasted',
    });
    expect(p).toBeInstanceOf(StaticTokenProvider);
  });

  it('errors when neither OAuth nor static token is available', () => {
    expect(() =>
      tokenProviderFromConfig({ baseUrl: 'https://api.intacct.com/ia/api/v1' }),
    ).toThrow(IntacctOAuthError);
  });
});
