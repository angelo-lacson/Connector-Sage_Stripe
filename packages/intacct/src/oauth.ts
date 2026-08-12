/**
 * OAuth client-credentials token provider for Sage Intacct REST.
 *
 * Access tokens expire in ~6 hours. This provider fetches a fresh token on
 * first use and again before expiry, so callers never hand-paste a Bearer
 * into Secrets Manager for routine operation.
 *
 * Token endpoint (confirmed on emsofttech-imp):
 *   POST {base}/oauth2/token
 *   grant_type=client_credentials + client_id + client_secret + scope + username
 */

import { StaticTokenProvider, type AccessTokenProvider } from './client.js';

export class IntacctOAuthError extends Error {
  override readonly name = 'IntacctOAuthError';
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: string,
  ) {
    super(message);
  }
}

export interface ClientCredentialsTokenProviderConfig {
  /** Full token URL, e.g. `https://api.intacct.com/ia/api/v1/oauth2/token`. */
  readonly tokenUrl: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** Web Services user, e.g. `stripe_sage_api@emsofttech-imp`. */
  readonly username: string;
  readonly scope?: string;
  /**
   * Seconds before `expires_in` to treat the token as stale. Default 120 —
   * enough margin for a slow JE post after the token was issued.
   */
  readonly refreshSkewSeconds?: number;
  readonly fetchImpl?: typeof fetch;
  /** Test seam: fixed clock. */
  readonly now?: () => number;
}

interface CachedToken {
  readonly accessToken: string;
  /** Epoch seconds when we should refresh (before Intacct's real expiry). */
  readonly refreshAtEpochSeconds: number;
}

export class ClientCredentialsTokenProvider implements AccessTokenProvider {
  private cached: CachedToken | undefined;
  private inflight: Promise<string> | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly skew: number;
  private readonly scope: string;

  constructor(private readonly config: ClientCredentialsTokenProviderConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.now = config.now ?? ((): number => Math.floor(Date.now() / 1000));
    this.skew = config.refreshSkewSeconds ?? 120;
    this.scope = config.scope ?? 'offline_access';
  }

  accessToken(): Promise<string> {
    const cached = this.cached;
    if (cached !== undefined && this.now() < cached.refreshAtEpochSeconds) {
      return Promise.resolve(cached.accessToken);
    }
    if (this.inflight !== undefined) return this.inflight;

    this.inflight = this.fetchToken().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async fetchToken(): Promise<string> {
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      scope: this.scope,
      username: this.config.username,
    });

    const response = await this.fetchImpl(this.config.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new IntacctOAuthError(
        `Intacct OAuth token request failed (${String(response.status)})`,
        response.status,
        text.slice(0, 500),
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new IntacctOAuthError(
        'Intacct OAuth response is not JSON',
        response.status,
        text.slice(0, 200),
      );
    }
    if (typeof parsed !== 'object' || parsed === null) {
      throw new IntacctOAuthError(
        'Intacct OAuth response is not an object',
        response.status,
        text.slice(0, 200),
      );
    }
    const record = parsed as Record<string, unknown>;
    const accessToken = record['access_token'];
    if (typeof accessToken !== 'string' || accessToken === '') {
      throw new IntacctOAuthError(
        'Intacct OAuth response missing access_token',
        response.status,
        text.slice(0, 200),
      );
    }

    const expiresIn = typeof record['expires_in'] === 'number' ? record['expires_in'] : 21600;
    const refreshAt = this.now() + Math.max(60, expiresIn - this.skew);
    this.cached = { accessToken, refreshAtEpochSeconds: refreshAt };
    return accessToken;
  }
}

/**
 * Prefer client-credentials auto-refresh when Client ID/secret/username are
 * set; otherwise fall back to a static Bearer (manual paste / tests).
 */
export function tokenProviderFromConfig(opts: {
  readonly baseUrl: string;
  readonly clientId?: string | undefined;
  readonly clientSecret?: string | undefined;
  readonly username?: string | undefined;
  readonly staticAccessToken?: string | undefined;
  readonly fetchImpl?: typeof fetch;
}): AccessTokenProvider {
  const { clientId, clientSecret, username } = opts;
  if (
    clientId !== undefined &&
    clientId !== '' &&
    clientSecret !== undefined &&
    clientSecret !== '' &&
    username !== undefined &&
    username !== ''
  ) {
    const base = opts.baseUrl.replace(/\/$/, '');
    return new ClientCredentialsTokenProvider({
      tokenUrl: `${base}/oauth2/token`,
      clientId,
      clientSecret,
      username,
      ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
    });
  }

  const staticToken = opts.staticAccessToken;
  if (staticToken === undefined || staticToken === '') {
    throw new IntacctOAuthError(
      'Intacct auth missing: set INTACCT_CLIENT_ID, INTACCT_CLIENT_SECRET, and INTACCT_USERNAME for auto-refresh, or INTACCT_ACCESS_TOKEN for a static Bearer',
    );
  }
  return new StaticTokenProvider(staticToken);
}
