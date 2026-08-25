/**
 * Pull AutoHub's **production** Stripe catalogue and invoices into DynamoDB.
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
 * `--dry` lists what would be pulled and writes nothing.
 *
 * Lands in `stripe-sage-<stage>-autohub`: `pk = TYPE#id`, `sk = META` or
 * `LINE#nnnn`, so an invoice and its lines come back in one Query. Items carry
 * a TTL — this is a copy of a client's customer data, and it should not outlive
 * the reason it was taken.
 *
 * Dates are **UTC**, matching Stripe's `created` and the connector's own date
 * handling. The default range adds a week of padding either side so that if
 * AutoHub's close is cut on local time, the boundary invoices are already here
 * and we are not asking for another pull.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchWriteCommand, DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { loadSecrets, pick, require_ } from '@stripe-sage/aws';

const STRIPE_API = 'https://api.stripe.com/v1';

/** Serial requests with a gap. Stripe's limits are per-account, so a fast pull
 *  spends AutoHub's production budget — 429s showed up at concurrency 6 during
 *  the 21 Aug cleanup. Slow is free; throttling them is not. */
const REQUEST_GAP_MS = 120;

/** DynamoDB's hard limit for BatchWriteItem. */
const BATCH_SIZE = 25;

/** How long the copy of AutoHub's data lives. Reproducible from Stripe in
 *  minutes, so there is no reason to keep customer names and emails around
 *  longer than the exercise that needed them. */
const TTL_DAYS = 90;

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

/**
 * Buffers items and flushes them 25 at a time — DynamoDB's BatchWriteItem cap.
 *
 * Unprocessed items are Dynamo telling us it is throttling, not an error, so
 * they are retried with backoff rather than dropped. A silent partial write
 * would be the worst outcome here: the comparison would run against data that
 * looks complete.
 */
class Landing {
  private buffer: Record<string, unknown>[] = [];
  private written = 0;
  private readonly expiresAt = Math.floor(Date.now() / 1000) + TTL_DAYS * 86_400;

  constructor(
    private readonly db: DynamoDBDocumentClient | undefined,
    private readonly table: string,
  ) {}

  get count(): number {
    return this.written;
  }

  async put(item: Record<string, unknown>): Promise<void> {
    this.written += 1;
    if (this.db === undefined) return;
    this.buffer.push({ ...item, expiresAt: this.expiresAt, pulledAt: new Date().toISOString() });
    if (this.buffer.length >= BATCH_SIZE) await this.flush();
  }

  async flush(): Promise<void> {
    if (this.db === undefined || this.buffer.length === 0) return;
    let pending = this.buffer.map((Item) => ({ PutRequest: { Item } }));
    this.buffer = [];

    for (let attempt = 0; pending.length > 0; attempt += 1) {
      const res = await this.db.send(
        new BatchWriteCommand({ RequestItems: { [this.table]: pending } }),
      );
      const unprocessed = res.UnprocessedItems?.[this.table] ?? [];
      if (unprocessed.length === 0) return;
      if (attempt >= 6) {
        throw new Error(`${unprocessed.length} items would not write after ${attempt} retries`);
      }
      await sleep(200 * 2 ** attempt);
      pending = unprocessed as typeof pending;
    }
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const bag = await loadSecrets();

  const key = require_(bag, 'AUTOHUB_STRIPE_READ_KEY');
  if (key.startsWith('sk_')) {
    // A plain secret key can write. The whole safety story here rests on the
    // credential being restricted, so verify it rather than trust the caller.
    throw new Error(
      'AUTOHUB_STRIPE_READ_KEY looks like a full secret key (sk_…). ' +
        'This script requires a restricted, read-only key (rk_…). Refusing to run.',
    );
  }

  const table =
    pick(bag, 'AUTOHUB_TABLE') ?? process.env['AUTOHUB_TABLE'] ?? 'stripe-sage-dev-autohub';
  const from = shift(opts.from, -opts.padDays);
  const to = shift(opts.to, opts.padDays + 1);
  const stripe = new Stripe(key);

  console.log('─'.repeat(64));
  console.log('  AutoHub production Stripe pull — READ ONLY');
  console.log('─'.repeat(64));
  console.log(`  range      ${opts.from} … ${opts.to} UTC`);
  console.log(`  padded to  ${from} … ${to}  (${opts.padDays}d either side)`);
  console.log(`  target     ${opts.dry ? 'DRY RUN — nothing written' : table}`);
  console.log();

  const db = opts.dry
    ? undefined
    : DynamoDBDocumentClient.from(new DynamoDBClient({}), {
        marshallOptions: { removeUndefinedValues: true },
      });
  const land = new Landing(db, table);
  const counts: Record<string, number> = {};
  const bump = (k: string): number => (counts[k] = (counts[k] ?? 0) + 1);

  // ── catalogue ──────────────────────────────────────────────────────────────
  // Not `active: true`. June's invoices reference products that have since been
  // archived, and filtering them out left 132 line-item products with no name.
  for await (const p of stripe.list('/products')) {
    await land.put({
      pk: `PRODUCT#${str(p, 'id')}`,
      sk: 'META',
      entity: 'PRODUCT',
      createdUtc: iso(p['created']) ?? '',
      id: str(p, 'id'),
      name: str(p, 'name'),
      description: str(p, 'description'),
      active: bool(p, 'active'),
      raw: JSON.stringify(p),
    });
    bump('products');
  }
  console.log(`  products    ${counts['products'] ?? 0}`);

  for await (const pr of stripe.list('/prices')) {
    const recurring = obj(pr['recurring']);
    await land.put({
      pk: `PRICE#${str(pr, 'id')}`,
      sk: 'META',
      entity: 'PRICE',
      createdUtc: iso(pr['created']) ?? '',
      id: str(pr, 'id'),
      productId: idOf(pr['product']),
      nickname: str(pr, 'nickname'),
      unitAmount: num(pr, 'unit_amount'),
      currency: str(pr, 'currency'),
      type: str(pr, 'type'),
      active: bool(pr, 'active'),
      recurringInterval: recurring !== undefined ? str(recurring, 'interval') : null,
      raw: JSON.stringify(pr),
    });
    bump('prices');
  }
  console.log(`  prices      ${counts['prices'] ?? 0}`);

  for await (const c of stripe.list('/customers')) {
    await land.put({
      pk: `CUSTOMER#${str(c, 'id')}`,
      sk: 'META',
      entity: 'CUSTOMER',
      createdUtc: iso(c['created']) ?? '',
      id: str(c, 'id'),
      name: str(c, 'name'),
      email: str(c, 'email'),
      description: str(c, 'description'),
      currency: str(c, 'currency'),
      delinquent: bool(c, 'delinquent'),
      raw: JSON.stringify(c),
    });
    bump('customers');
  }
  console.log(`  customers   ${counts['customers'] ?? 0}`);

  if (opts.catalogOnly) {
    console.log('\n  --catalog-only: stopping before invoices.');
  } else {
    // ── invoices ─────────────────────────────────────────────────────────────
    const range = { 'created[gte]': String(epoch(from)), 'created[lt]': String(epoch(to)) };

    for await (const inv of stripe.list('/invoices', range)) {
      const invoiceId = str(inv, 'id');
      if (invoiceId === null) continue;
      const transitions = obj(inv['status_transitions']) ?? {};
      const metadata = obj(inv['metadata']) ?? {};

      // Lines are a paginated sublist capped at 10 on a list response. Only pay
      // for the extra call when there genuinely are more.
      const inline = obj(inv['lines']);
      let lines: Json[] = Array.isArray(inline?.['data']) ? (inline['data'] as Json[]) : [];
      if (inline?.['has_more'] === true) {
        lines = [];
        for await (const l of stripe.list(`/invoices/${invoiceId}/lines`)) lines.push(l);
      }

      await land.put({
        pk: `INVOICE#${invoiceId}`,
        sk: 'META',
        entity: 'INVOICE',
        createdUtc: iso(inv['created']) ?? '',
        id: invoiceId,
        number: str(inv, 'number'),
        customerId: idOf(inv['customer']),
        customerName: str(inv, 'customer_name'),
        customerEmail: str(inv, 'customer_email'),
        status: str(inv, 'status'),
        currency: str(inv, 'currency'),
        subtotal: num(inv, 'subtotal'),
        total: num(inv, 'total'),
        amountDue: num(inv, 'amount_due'),
        amountPaid: num(inv, 'amount_paid'),
        amountRemaining: num(inv, 'amount_remaining'),
        dueDateUtc: iso(inv['due_date']),
        finalizedAtUtc: iso(transitions['finalized_at']),
        paidAtUtc: iso(transitions['paid_at']),
        voidedAtUtc: iso(transitions['voided_at']),
        markedUncollectibleAtUtc: iso(transitions['marked_uncollectible_at']),
        collectionMethod: str(inv, 'collection_method'),
        billingReason: str(inv, 'billing_reason'),
        subscriptionId: idOf(inv['subscription']),
        chargeId: idOf(inv['charge']),
        paymentIntentId: idOf(inv['payment_intent']),
        // Set by Leg B on anything it creates. Must be null on every AutoHub
        // row — a value here would mean we are reading something we wrote.
        sageInvoiceId: str(metadata, 'sage_invoice_id'),
        lineCount: lines.length,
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

        await land.put({
          pk: `INVOICE#${invoiceId}`,
          sk: `LINE#${String(position).padStart(4, '0')}`,
          entity: 'LINE',
          createdUtc: iso(inv['created']) ?? '',
          invoiceId,
          lineId: str(line, 'id'),
          position,
          description: str(line, 'description'),
          amount: num(line, 'amount'),
          quantity: num(line, 'quantity'),
          currency: str(line, 'currency'),
          // Older API versions expose price.id/price.product; newer ones move
          // the same values under pricing.price_details. Resolve both.
          priceId:
            price !== undefined ? str(price, 'id') : details !== undefined ? str(details, 'price') : null,
          productId:
            price !== undefined
              ? idOf(price['product'])
              : details !== undefined
                ? str(details, 'product')
                : null,
          discountAmount: discounts.reduce((sum, d) => sum + (num(d, 'amount') ?? 0), 0),
          periodStartUtc: iso(period['start']),
          periodEndUtc: iso(period['end']),
          raw: JSON.stringify(line),
        });
        bump('lines');
      }
    }
    console.log(`  invoices    ${counts['invoices'] ?? 0}`);
    console.log(`  lines       ${counts['lines'] ?? 0}`);

    for await (const cn of stripe.list('/credit_notes')) {
      const created = num(cn, 'created');
      if (created === null || created < epoch(from) || created >= epoch(to)) continue;
      await land.put({
        pk: `CREDITNOTE#${str(cn, 'id')}`,
        sk: 'META',
        entity: 'CREDITNOTE',
        createdUtc: iso(cn['created']) ?? '',
        id: str(cn, 'id'),
        invoiceId: idOf(cn['invoice']),
        customerId: idOf(cn['customer']),
        number: str(cn, 'number'),
        status: str(cn, 'status'),
        type: str(cn, 'type'),
        currency: str(cn, 'currency'),
        amount: num(cn, 'amount'),
        raw: JSON.stringify(cn),
      });
      bump('creditNotes');
    }
    console.log(`  credit notes ${counts['creditNotes'] ?? 0}   <- unhandled by the connector`);
  }

  // One row per pull, so a later question about provenance has an answer.
  await land.put({
    pk: `RUN#${new Date().toISOString()}`,
    sk: 'META',
    entity: 'RUN',
    createdUtc: new Date().toISOString(),
    rangeFromUtc: from,
    rangeToUtc: to,
    stripeApiVersion: stripe.version,
    requests: stripe.requestCount,
    counts: JSON.stringify(counts),
  });
  await land.flush();

  console.log();
  console.log(`  API version ${stripe.version}`);
  console.log(`  requests    ${stripe.requestCount}`);
  console.log(opts.dry ? '\n  DRY RUN — nothing was written.' : `\n  ${land.count} items written to ${table}.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
