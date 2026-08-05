import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ConfigError,
  isDryRun,
  loadSecrets,
  pick,
  require_,
  __setSecretCache,
} from '../src/config.js';

const ORIGINAL = { ...process.env };

function fakeSecretsClient(secretString: string | undefined) {
  return {
    send: () => Promise.resolve({ SecretString: secretString }),
  } as never;
}

beforeEach(() => {
  __setSecretCache(undefined);
});

afterEach(() => {
  process.env = { ...ORIGINAL };
  __setSecretCache(undefined);
});

describe('isDryRun — the safety default', () => {
  it('is true when nothing is configured at all', () => {
    delete process.env['DRY_RUN'];
    expect(isDryRun({})).toBe(true);
  });

  it.each(['false', 'FALSE', ' false ', '0', 'no'])('is false only for an explicit %s', (raw) => {
    expect(isDryRun({ DRY_RUN: raw })).toBe(false);
  });

  it.each(['true', 'yes', '', 'maybe', 'flase'])(
    'treats %s as dry run rather than guessing "write"',
    (raw) => {
      // A typo in a deploy parameter must never enable posting to a ledger.
      expect(isDryRun({ DRY_RUN: raw })).toBe(true);
    },
  );
});

describe('pick / require_', () => {
  it('prefers the environment over the stored secret', () => {
    process.env['THING'] = 'from-env';
    expect(pick({ THING: 'from-secret' }, 'THING')).toBe('from-env');
  });

  it('falls back to the secret, then the default', () => {
    delete process.env['THING'];
    expect(pick({ THING: 'from-secret' }, 'THING')).toBe('from-secret');
    expect(pick({}, 'THING', 'fallback')).toBe('fallback');
    expect(pick({}, 'THING')).toBeUndefined();
  });

  it('treats an empty value as absent, not as a deliberate blank', () => {
    process.env['THING'] = '';
    expect(pick({ THING: 'from-secret' }, 'THING')).toBe('from-secret');
  });

  it('require_ fails loudly rather than returning undefined', () => {
    delete process.env['MISSING'];
    expect(() => require_({}, 'MISSING')).toThrow(ConfigError);
  });
});

describe('loadSecrets', () => {
  it('returns {} when no secret name is configured', async () => {
    delete process.env['APP_SECRET_NAME'];
    expect(await loadSecrets()).toEqual({});
  });

  it('parses the JSON object and stringifies every value', async () => {
    const bag = await loadSecrets({
      secretName: 'stripe-sage/test',
      client: fakeSecretsClient(JSON.stringify({ A: 'one', B: 2, C: true })),
    });
    expect(bag).toEqual({ A: 'one', B: '2', C: 'true' });
  });

  it('caches for the container lifetime — one fetch, not one per invocation', async () => {
    let calls = 0;
    const client = {
      send: () => {
        calls += 1;
        return Promise.resolve({ SecretString: '{"A":"one"}' });
      },
    } as never;

    await loadSecrets({ secretName: 's', client });
    await loadSecrets({ secretName: 's', client });
    expect(calls).toBe(1);
  });

  it.each([
    ['no SecretString', undefined],
    ['not JSON', 'nope'],
    ['a JSON array', '[1,2]'],
    ['a JSON scalar', '"hello"'],
  ])('rejects %s rather than starting up half-configured', async (_label, payload) => {
    await expect(
      loadSecrets({ secretName: 's', client: fakeSecretsClient(payload) }),
    ).rejects.toThrow(ConfigError);
  });
});
