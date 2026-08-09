/**
 * Configuration and secret loading, following the house pattern from
 * `AI-Call-Logger-EventDriven`: **one** JSON secret in Secrets Manager, named by
 * the `APP_SECRET_NAME` environment variable, with environment variables taking
 * precedence over stored values. One secret rather than several means one IAM
 * grant, one rotation, and one place to look.
 *
 * The fetch is cached for the lifetime of the Lambda container — Secrets Manager
 * is billed per call and a warm container would otherwise refetch on every
 * invocation. A rotated secret therefore takes effect on the next cold start,
 * which is the same trade the reference project makes.
 *
 * `secret.example.json` at the repo root documents the expected keys. No real
 * value is ever committed.
 */

import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

export type SecretBag = Readonly<Record<string, string>>;

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

let cached: SecretBag | undefined;

/** Test seam: pre-seed or clear the container-lifetime cache. */
export function __setSecretCache(bag: SecretBag | undefined): void {
  cached = bag;
}

export interface LoadSecretsOptions {
  readonly secretName?: string | undefined;
  readonly client?: Pick<SecretsManagerClient, 'send'>;
}

/** Load the application secret bag, or `{}` when no secret is configured. */
export async function loadSecrets(opts: LoadSecretsOptions = {}): Promise<SecretBag> {
  if (cached !== undefined) return cached;

  const secretName = (opts.secretName ?? process.env['APP_SECRET_NAME'] ?? '').trim();
  if (secretName === '') {
    cached = {};
    return cached;
  }

  const client = opts.client ?? new SecretsManagerClient({});
  const response = await client.send(new GetSecretValueCommand({ SecretId: secretName }));
  const raw = response.SecretString;
  if (raw === undefined || raw === '') {
    throw new ConfigError(`secret ${secretName} has no SecretString`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError(`secret ${secretName} is not valid JSON`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ConfigError(`secret ${secretName} must be a JSON object`);
  }

  const bag: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (value !== null && value !== undefined) bag[key] = String(value);
  }
  cached = bag;
  return cached;
}

/** Environment first, then the secret bag, then the default. */
export function pick(bag: SecretBag, name: string, fallback?: string): string | undefined {
  const fromEnv = process.env[name];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  const stored = bag[name];
  if (stored !== undefined && stored !== '') return stored;
  return fallback;
}

/** Same as `pick`, but a missing value is a startup error rather than undefined. */
export function require_(bag: SecretBag, name: string): string {
  const value = pick(bag, name);
  if (value === undefined) {
    throw new ConfigError(`${name} is not set — provide it as an env var or in APP_SECRET_NAME`);
  }
  return value;
}

/**
 * `DRY_RUN` defaults to **true**. Posting to a real ledger has to be an
 * explicit, deliberate act: an unset or malformed value must never mean "write".
 */
export function isDryRun(bag: SecretBag = {}): boolean {
  const raw = (pick(bag, 'DRY_RUN', 'true') ?? 'true').trim().toLowerCase();
  return !['false', '0', 'no'].includes(raw);
}
