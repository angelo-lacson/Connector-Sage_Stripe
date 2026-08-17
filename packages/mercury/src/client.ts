/**
 * Mercury Banking API client. Sandbox base is
 * `https://api-sandbox.mercury.com/api/v1`. Token is Bearer
 * `secret-token:mercury_sandbox_…` (or production). Never log the token.
 */

export interface MercuryClientConfig {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetchImpl?: typeof fetch;
}

export interface ListTransactionsQuery {
  readonly accountId: string;
  readonly start?: string;
  readonly end?: string;
  readonly status?: string;
  readonly limit?: number;
}

export class MercuryHttpError extends Error {
  override readonly name = 'MercuryHttpError';
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Mercury responded ${String(status)}: ${body.slice(0, 500)}`);
  }
}

export class MercuryClient {
  constructor(private readonly config: MercuryClientConfig) {}

  async listTransactions(query: ListTransactionsQuery): Promise<unknown[]> {
    const limit = query.limit ?? 1000;
    const out: unknown[] = [];
    let offset = 0;
    for (;;) {
      const params = new URLSearchParams();
      params.set('limit', String(limit));
      params.set('offset', String(offset));
      params.set('order', 'desc');
      if (query.start !== undefined && query.start !== '') params.set('start', query.start);
      if (query.end !== undefined && query.end !== '') params.set('end', query.end);
      if (query.status !== undefined && query.status !== '') params.set('status', query.status);
      const path = `/account/${encodeURIComponent(query.accountId)}/transactions?${params.toString()}`;
      const body = await this.getJson(path);
      const rows = transactionsOf(body);
      out.push(...rows);
      if (rows.length < limit) break;
      offset += rows.length;
    }
    return out;
  }

  private async getJson(path: string): Promise<unknown> {
    const doFetch = this.config.fetchImpl ?? fetch;
    const base = this.config.baseUrl.replace(/\/$/, '');
    const response = await doFetch(`${base}${path}`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${this.config.token}`,
        accept: 'application/json',
      },
    });
    const text = await response.text();
    if (!response.ok) throw new MercuryHttpError(response.status, text);
    return text === '' ? undefined : JSON.parse(text);
  }
}

function transactionsOf(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  if (typeof body !== 'object' || body === null) return [];
  const rec = body as Record<string, unknown>;
  const rows = rec['transactions'] ?? rec['data'];
  return Array.isArray(rows) ? rows : [];
}
