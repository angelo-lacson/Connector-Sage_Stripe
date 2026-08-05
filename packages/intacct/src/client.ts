/**
 * Minimal Intacct REST client. Everything unconfirmed about the live tenant is
 * injected: base URL and company ID arrive with the sandbox coordinates, auth
 * is a pluggable token provider (OAuth details unconfirmed), and `fetch` is
 * injectable for tests.
 *
 * Dry-run is a first-class mode, not a test hack: governance requires no live
 * writes without approval (and the sandbox is the only permitted target until
 * then), so the orchestrator can run the entire pipeline with `dryRun: true`
 * and emit the exact payloads for review.
 */

import { toJournalEntryPayload, type IntacctJournalEntryPayload, type PayloadOptions } from './payload.js';
import type { JournalLine } from '@stripe-sage/core';

/** Auth port. OAuth client-credentials impl lands once the flow is confirmed. */
export interface AccessTokenProvider {
  accessToken(): Promise<string>;
}

/** For a manually-issued sandbox token; never for production credentials. */
export class StaticTokenProvider implements AccessTokenProvider {
  constructor(private readonly token: string) {}
  accessToken(): Promise<string> {
    return Promise.resolve(this.token);
  }
}

export interface IntacctClientConfig {
  /** e.g. the sandbox tenant base, no trailing slash. Still awaited from Mohit. */
  readonly baseUrl: string;
  readonly tokenProvider: AccessTokenProvider;
  /** Build and validate everything, send nothing. */
  readonly dryRun?: boolean;
  /**
   * Payload shaping, notably the `SERVICE_PROVIDER` field name (Q3). Comes from
   * the tenant profile — without it the custom dimension is omitted, which is
   * the correct default while Q3 is unresolved.
   */
  readonly payload?: PayloadOptions;
  readonly fetchImpl?: typeof fetch;
}

export type PostJournalEntryResult =
  | { readonly posted: false; readonly payload: IntacctJournalEntryPayload }
  | {
      readonly posted: true;
      readonly payload: IntacctJournalEntryPayload;
      /** Intacct's key for the created entry, when the response carries one. */
      readonly intacctRef: string | undefined;
      readonly response: unknown;
    };

export class IntacctHttpError extends Error {
  override readonly name = 'IntacctHttpError';
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Intacct responded ${String(status)}: ${body.slice(0, 500)}`);
  }
}

const JOURNAL_ENTRY_PATH = '/objects/general-ledger/journal-entry';

export class IntacctClient {
  constructor(private readonly config: IntacctClientConfig) {}

  async postJournalEntry(lines: readonly JournalLine[]): Promise<PostJournalEntryResult> {
    const payload = toJournalEntryPayload(lines, this.config.payload ?? {});
    if (this.config.dryRun === true) {
      return { posted: false, payload };
    }

    const doFetch = this.config.fetchImpl ?? fetch;
    const token = await this.config.tokenProvider.accessToken();
    const response = await doFetch(`${this.config.baseUrl}${JOURNAL_ENTRY_PATH}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const text = await response.text();
    if (!response.ok) throw new IntacctHttpError(response.status, text);

    const body: unknown = text === '' ? undefined : JSON.parse(text);
    return { posted: true, payload, intacctRef: extractRef(body), response: body };
  }
}

/**
 * Best-effort extraction of the created entry's key from the REST response
 * envelope (`ia::result`). Shape unverified until the sandbox is reachable —
 * callers must tolerate `undefined` and reconcile refs manually if absent.
 */
function extractRef(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const result = (body as Record<string, unknown>)['ia::result'];
  if (typeof result !== 'object' || result === null) return undefined;
  const key = (result as Record<string, unknown>)['key'] ?? (result as Record<string, unknown>)['id'];
  return typeof key === 'string' || typeof key === 'number' ? String(key) : undefined;
}
