/**
 * Pull AutoHub's **production** Stripe catalogue and invoices into Neon.
 *
 * Read-only by construction. The credential is `AUTOHUB_STRIPE_READ_KEY` — a
 * separate field from `STRIPE_SECRET_KEY` on purpose, so no ordinary code path
 * can reach AutoHub's account: only this script names that field. The key
 * itself carries no write scopes, so a mistake here cannot create a charge, an
 * invoice or a refund on their books.
 *
 * Every object is stored whole in a `raw` jsonb column beside the extracted
 * ones. A pull costs AutoHub rate-limit budget; a question we did not think to
 * ask should not cost them a second one.
 *
 *   npm run autohub:pull -- --from 2026-06-01 --to 2026-07-31
 *   npm run autohub:pull -- --from 2026-06-01 --to 2026-07-31 --catalog-only
 *   npm run autohub:pull -- --from 2026-06-01 --to 2026-07-31 --dry
 *
 * `--dry` lists what would be pulled and writes nothing to Neon.
 *
 * Dates are **UTC**, matching Stripe's `created` and the connector's own date
 * handling. The default range adds a week of padding either side so that if
 * AutoHub's close is cut on local time, the boundary invoices are already here
 * and we are not asking for another pull.
 */

import { loadSecrets, pick, require_ } from '@stripe-sage/aws';
import { Client } from 'pg';

const STRIPE_API = 'https://api.stripe.com/v1';

/** Serial requests with a gap. Stripe's limits are per-account, so a fast pull
 *  spends AutoHub's production budget — 429s showed up at concurrency 6 during
 *  the 21 Aug cleanup. Slow is free; throttling them is not. */
const REQUEST_GAP_MS = 120;

interface Options {
  readonly from: string;
  readonly to: string;
  readonly padDays: number;
  readonly catalogOnly: boolean;
  readonly dry: boolean;
}

function parseArgs(argv: readonly string[]): Options {
  const at = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i === -1 ? undefined : argv[i + 1];
  };
  const from = at('--from');
  const to = at('--to');
  if (from === undefined || to === undefined) {
    throw new Error('--from and --to are required, as YYYY-MM-DD (UTC)');
  }
  return {
    from,
    to,
    padDays: Number(at('--pad') ?? 7),
    catalogOnly: argv.includes('--catalog-only'),
    dry: argv.includes('--dry'),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const epoch = (date: string): number => Math.floor(Date.parse(`${date}T00:00:00Z`) / 1000);
const shift = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const iso = (seconds: unknown): string | null =>
  typeof seconds === 'number' ? new Date(seconds * 1000).toISOString() : null;

type Json = Record<string, unknown>;

const str = (o: Json, k: string): string | null => (typeof o[k] === 'string' ? (o[k] as string) : null);
const num = (o: Json, k: string): number | null => (typeof o[k] === 'number' ? (o[k] as number) : null);
const bool = (o: Json, k: string): boolean | null => (typeof o[k] === 'boolean' ? (o[k] as boolean) : null);
const obj = (v: unknown): Json | undefined =>
  typeof v === 'object' && v !== null ? (v as Json) : undefined;

/** Stripe returns an id, or an expanded object with one. Both mean the same thing. */
function idOf(value: unknown): string | null {
  if (typeof value === 'string') return value;
  const o = obj(value);
  return o !== undefined && typeof o['id'] === 'string' ? (o['id'] as string) : null;
}

class Stripe {
  private calls = 0;
  private apiVersion = '(unknown)';

  constructor(private readonly key: string) {}

  get requestCount(): number {
    return this.calls;
  }
  get version(): string {
    return this.apiVersion;
  }

  async get(path: string, params: Record<string, string> = {}): Promise<Json> {
    if (this.calls > 0) await sleep(REQUEST_GAP_MS);
    this.calls += 1;
    const qs = new URLSearchParams(params).toString();
    const url = `${STRIPE_API}${path}${qs === '' ? '' : `?${qs}`}`;

    for (let attempt = 0; ; attempt += 1) {
      const res = await fetch(url, { headers: { authorization: `Bearer ${this.key}` } });
      this.apiVersion = res.headers.get('stripe-version') ?? this.apiVersion;

      // 429 on a read means we are crowding AutoHub's own traffic. Back off
      // hard rather than retrying tightly.
      if (res.status === 429 && attempt < 5) {
        const wait = 2000 * 2 ** attempt;
        console.warn(`  rate limited — backing off ${wait}ms`);
        await sleep(wait);
        continue;
      }
      const text = await res.text();
      if (!res.ok) throw new Error(`GET ${path} → ${res.status} ${text.slice(0, 300)}`);
      return JSON.parse(text) as Json;
    }
  }

  /** Walk a Stripe list endpoint to exhaustion. */
  async *list(path: string, params: Record<string, string> = {}): AsyncGenerator<Json> {
    let startingAfter: string | undefined;
    for (;;) {
      const page = await this.get(path, {
        ...params,
        limit: '100',
        ...(startingAfter !== undefined ? { starting_after: startingAfter } : {}),
      });
      const data = Array.isArray(page['data']) ? (page['data'] as Json[]) : [];
      for (const row of data) yield row;
      if (page['has_more'] !== true || data.length === 0) return;
      startingAfter = str(data[data.length - 1]!, 'id') ?? undefined;
      if (startingAfter === undefined) return;
    }
  }
}

/** Upsert helper: builds `insert … on conflict do update` from a column map. */
function upsert(table: string, keys: readonly string[], row: Record<string, unknown>): {
  text: string;
  values: unknown[];
} {
  const cols = Object.keys(row);
  const placeholders = cols.map((_, i) => `$${i + 1}`);
  const updates = cols
    .filter((c) => !keys.includes(c))
    .map((c) => `${c} = excluded.${c}`)
    .join(', ');
  return {
    text:
      `insert into ${table} (${cols.join(', ')}) values (${placeholders.join(', ')}) ` +
      `on conflict (${keys.join(', ')}) do update set ${updates}`,
    values: cols.map((c) => row[c]),
  };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const bag = await loadSecrets();

  const key = require_(bag, 'AUTOHUB_STRIPE_READ_KEY');
  if (key.startsWith('sk_')) {
    // A plain secret key can write. The whole safety story here rests on the
    // credential being restricted, so refuse rather than trust the caller.
    throw new Error(
      'AUTOHUB_STRIPE_READ_KEY looks like a full secret key (sk_…). ' +
        'This script requires a restricted, read-only key (rk_…). Refusing to run.',
    );
  }
  const neonUrl = pick(bag, 'NEON_DATABASE_URL') ?? process.env['NEON_DATABASE_URL'];
  if (neonUrl === undefined && !opts.dry) {
    throw new Error('NEON_DATABASE_URL is not set — add it to the secret, or pass --dry');
  }

  const from = shift(opts.from, -opts.padDays);
  const to = shift(opts.to, opts.padDays + 1);
  const stripe = new Stripe(key);

  console.log('─'.repeat(64));
  console.log('  AutoHub production Stripe pull — READ ONLY');
  console.log('─'.repeat(64));
  console.log(`  range      ${opts.from} … ${opts.to} UTC`);
  console.log(`  padded to  ${from} … ${to}  (${opts.padDays}d either side)`);
  console.log(`  target     ${opts.dry ? 'DRY RUN — nothing written' : 'Neon'}`);
  console.log();

  const db = opts.dry ? undefined : new Client({ connectionString: neonUrl });
  if (db !== undefined) await db.connect();

  const write = async (table: string, keys: readonly string[], row: Record<string, unknown>): Promise<void> => {
    if (db === undefined) return;
    const { text, values } = upsert(table, keys, row);
    await db.query(text, values);
  };

  const counts: Record<string, number> = {};
  const bump = (k: string): number => (counts[k] = (counts[k] ?? 0) + 1);

  try {
    // ── catalogue ────────────────────────────────────────────────────────────
    for await (const p of stripe.list('/products', { active: 'true' })) {
      await write('autohub.stripe_products', ['id'], {
        id: str(p, 'id'),
        name: str(p, 'name'),
        description: str(p, 'description'),
        active: bool(p, 'active'),
        created_utc: iso(p['created']),
        raw: JSON.stringify(p),
      });
      bump('products');
    }
    console.log(`  products    ${counts['products'] ?? 0}`);

    for await (const pr of stripe.list('/prices')) {
      const recurring = obj(pr['recurring']);
      await write('autohub.stripe_prices', ['id'], {
        id: str(pr, 'id'),
        product_id: idOf(pr['product']),
        nickname: str(pr, 'nickname'),
        unit_amount: num(pr, 'unit_amount'),
        currency: str(pr, 'currency'),
        type: str(pr, 'type'),
        active: bool(pr, 'active'),
        recurring_interval: recurring !== undefined ? str(recurring, 'interval') : null,
        created_utc: iso(pr['created']),
        raw: JSON.stringify(pr),
      });
      bump('prices');
    }
    console.log(`  prices      ${counts['prices'] ?? 0}`);

    for await (const c of stripe.list('/customers')) {
      await write('autohub.stripe_customers', ['id'], {
        id: str(c, 'id'),
        name: str(c, 'name'),
        email: str(c, 'email'),
        description: str(c, 'description'),
        currency: str(c, 'currency'),
        delinquent: bool(c, 'delinquent'),
        created_utc: iso(c['created']),
        raw: JSON.stringify(c),
      });
      bump('customers');
    }
    console.log(`  customers   ${counts['customers'] ?? 0}`);

    if (opts.catalogOnly) {
      console.log('\n  --catalog-only: stopping before invoices.');
    } else {
      // ── invoices ───────────────────────────────────────────────────────────
      const range = { 'created[gte]': String(epoch(from)), 'created[lt]': String(epoch(to)) };

      for await (const inv of stripe.list('/invoices', range)) {
        const invoiceId = str(inv, 'id');
        if (invoiceId === null) continue;
        const transitions = obj(inv['status_transitions']) ?? {};
        const metadata = obj(inv['metadata']) ?? {};

        // Lines are a paginated sublist capped at 10 on a list response. Only
        // pay for the extra call when there genuinely are more.
        const inline = obj(inv['lines']);
        let lines: Json[] = Array.isArray(inline?.['data']) ? (inline!['data'] as Json[]) : [];
        if (inline?.['has_more'] === true) {
          lines = [];
          for await (const l of stripe.list(`/invoices/${invoiceId}/lines`)) lines.push(l);
        }

        await write('autohub.stripe_invoices', ['id'], {
          id: invoiceId,
          number: str(inv, 'number'),
          customer_id: idOf(inv['customer']),
          customer_name: str(inv, 'customer_name'),
          customer_email: str(inv, 'customer_email'),
          status: str(inv, 'status'),
          currency: str(inv, 'currency'),
          subtotal: num(inv, 'subtotal'),
          total: num(inv, 'total'),
          amount_due: num(inv, 'amount_due'),
          amount_paid: num(inv, 'amount_paid'),
          amount_remaining: num(inv, 'amount_remaining'),
          created_utc: iso(inv['created']),
          due_date_utc: iso(inv['due_date']),
          finalized_at_utc: iso(transitions['finalized_at']),
          paid_at_utc: iso(transitions['paid_at']),
          voided_at_utc: iso(transitions['voided_at']),
          marked_uncollectible_at_utc: iso(transitions['marked_uncollectible_at']),
          collection_method: str(inv, 'collection_method'),
          billing_reason: str(inv, 'billing_reason'),
          subscription_id: idOf(inv['subscription']),
          charge_id: idOf(inv['charge']),
          payment_intent_id: idOf(inv['payment_intent']),
          sage_invoice_id: str(metadata, 'sage_invoice_id'),
          line_count: lines.length,
          raw: JSON.stringify(inv),
        });
        bump('invoices');

        for (const [position, line] of lines.entries()) {
          const price = obj(line['price']);
          const details = obj(obj(line['pricing'])?.['price_details']);
          const period = obj(line['period']) ?? {};
          const discounts = Array.isArray(line['discount_amounts'])
            ? (line['discount_amounts'] as Json[])
            : [];

          await write('autohub.stripe_invoice_lines', ['invoice_id', 'line_id'], {
            invoice_id: invoiceId,
            line_id: str(line, 'id') ?? `${invoiceId}#${position}`,
            position,
            description: str(line, 'description'),
            amount: num(line, 'amount'),
            quantity: num(line, 'quantity'),
            currency: str(line, 'currency'),
            price_id: price !== undefined ? str(price, 'id') : details !== undefined ? str(details, 'price') : null,
            product_id:
              price !== undefined
                ? idOf(price['product'])
                : details !== undefined
                  ? str(details, 'product')
                  : null,
            discount_amount: discounts.reduce((sum, d) => sum + (num(d, 'amount') ?? 0), 0),
            period_start_utc: iso(period['start']),
            period_end_utc: iso(period['end']),
            raw: JSON.stringify(line),
          });
          bump('invoice_lines');
        }
      }
      console.log(`  invoices    ${counts['invoices'] ?? 0}`);
      console.log(`  lines       ${counts['invoice_lines'] ?? 0}`);

      for await (const cn of stripe.list('/credit_notes')) {
        const created = num(cn, 'created');
        if (created === null || created < epoch(from) || created >= epoch(to)) continue;
        await write('autohub.stripe_credit_notes', ['id'], {
          id: str(cn, 'id'),
          invoice_id: idOf(cn['invoice']),
          customer_id: idOf(cn['customer']),
          number: str(cn, 'number'),
          status: str(cn, 'status'),
          type: str(cn, 'type'),
          currency: str(cn, 'currency'),
          amount: num(cn, 'amount'),
          created_utc: iso(cn['created']),
          raw: JSON.stringify(cn),
        });
        bump('credit_notes');
      }
      console.log(`  credit notes ${counts['credit_notes'] ?? 0}   <- unhandled by the connector`);
    }

    if (db !== undefined) {
      await db.query(
        `insert into autohub.pull_runs
           (finished_at, range_from_utc, range_to_utc, stripe_api_version, counts, note)
         values (now(), $1, $2, $3, $4, $5)`,
        [`${from}T00:00:00Z`, `${to}T00:00:00Z`, stripe.version, JSON.stringify(counts), 'read-only pull'],
      );
    }

    console.log();
    console.log(`  API version ${stripe.version}`);
    console.log(`  requests    ${stripe.requestCount}`);
    console.log(opts.dry ? '\n  DRY RUN — nothing was written.' : '\n  Written to Neon.');
  } finally {
    if (db !== undefined) await db.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
