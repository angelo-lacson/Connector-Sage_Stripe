/**
 * Derive the Stripe product → Intacct item (`PR-…`) mapping from what finance
 * actually did, rather than guessing it or asking someone to recall it.
 *
 * Both halves of December 2025 are on hand:
 *
 *   fixtures/dec-week5-full.csv   the journal finance posted for Dec 29–31
 *   DynamoDB (pulled)             the Stripe invoices behind it
 *
 * The journal decomposes each invoice line into three rows sharing a customer
 * and an item code:
 *
 *   Cr 23000  gross      <- joins to the Stripe line amount
 *   Dr 23000  discount
 *   Dr 11001  net
 *
 * Stripe line `amount` is **gross** (verified: sum(lines) === subtotal on
 * 3,004 of 3,006 June/July invoices), so the gross credits are the side that
 * matches. Joining on (customer, amount) yields (product, item) pairs.
 *
 * Ambiguity is reported, never resolved silently: if one customer has two
 * lines at the same amount but different products, that pair is marked and
 * excluded from the confident set. A mapping that is 96% right is not a
 * mapping — it is a slow leak.
 *
 *   npm run autohub:itemmap
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';

const TABLE = process.env['AUTOHUB_TABLE'] ?? 'stripe-sage-dev-autohub';
const JE_FILE = fileURLToPath(new URL('../fixtures/dec-week5-full.csv', import.meta.url));

/** The journal covers Dec 29–31 2025; it is dated 12/31 throughout. */
const FROM = '2025-12-29';
const TO = '2026-01-01';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

interface JeRow {
  readonly item: string;
  readonly customer: string;
  readonly account: string;
  readonly debit: number;
  readonly credit: number;
  readonly provider: string;
}

function readJe(): JeRow[] {
  const text = readFileSync(JE_FILE, 'utf8').trim();
  const [header, ...lines] = text.split(/\r?\n/);
  const cols = header!.split(',');
  const at = (parts: string[], name: string): string => parts[cols.indexOf(name)] ?? '';

  return lines.map((line) => {
    // The template has no quoted commas in the fields we read; provider names
    // are the only free text and they sit last.
    const parts = line.split(',');
    return {
      item: at(parts, 'GLENTRY_ITEMID'),
      customer: at(parts, 'GLENTRY_CUSTOMERID'),
      account: at(parts, 'ACCT_NO'),
      debit: Number(at(parts, 'DEBIT') || 0),
      credit: Number(at(parts, 'CREDIT') || 0),
      provider: at(parts, 'SERVICE_PROVIDER'),
    };
  });
}

async function queryAll(entity: string, from: string, to: string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const res = await db.send(
      new QueryCommand({
        TableName: TABLE,
        IndexName: 'entity-created',
        KeyConditionExpression: 'entity = :e AND createdUtc BETWEEN :a AND :b',
        ExpressionAttributeValues: { ':e': entity, ':a': from, ':b': to },
        ...(start !== undefined ? { ExclusiveStartKey: start } : {}),
      }),
    );
    out.push(...((res.Items ?? []) as Record<string, unknown>[]));
    start = res.LastEvaluatedKey;
  } while (start !== undefined);
  return out;
}

const money = (cents: number): string =>
  `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

async function main(): Promise<void> {
  const je = readJe();
  const [invoices, lines, products] = await Promise.all([
    queryAll('INVOICE', FROM, TO),
    queryAll('LINE', FROM, TO),
    queryAll('PRODUCT', '1970-01-01', '2099-01-01'),
  ]);

  const productName = new Map(products.map((p) => [String(p['id']), String(p['name'] ?? '')]));
  const customerOf = new Map(invoices.map((i) => [String(i['id']), String(i['customerId'] ?? '')]));

  // ── the two sides, keyed the same way ──────────────────────────────────────
  // gross credits only: those are the rows whose amount equals a Stripe line.
  const jeGross = je.filter((r) => r.account === '23000' && r.credit > 0);

  type Key = string;
  const key = (customer: string, cents: number): Key => `${customer}#${cents}`;

  const jeByKey = new Map<Key, JeRow[]>();
  for (const r of jeGross) {
    const k = key(r.customer, Math.round(r.credit * 100));
    jeByKey.set(k, [...(jeByKey.get(k) ?? []), r]);
  }

  const stripeByKey = new Map<Key, Record<string, unknown>[]>();
  for (const l of lines) {
    const customer = customerOf.get(String(l['invoiceId'])) ?? '';
    const cents = Number(l['amount'] ?? 0);
    if (customer === '' || cents <= 0) continue;
    const k = key(customer, cents);
    stripeByKey.set(k, [...(stripeByKey.get(k) ?? []), l]);
  }

  console.log('═'.repeat(74));
  console.log('  Item mapping derived from December 2025 — Stripe product vs finance');
  console.log('═'.repeat(74));
  console.log(`  journal rows (Cr 23000 gross)   ${jeGross.length}`);
  console.log(`  Stripe lines ${FROM}..${TO}     ${lines.length}   across ${invoices.length} invoices`);

  // ── join ───────────────────────────────────────────────────────────────────
  const pairs = new Map<string, Map<string, number>>(); // product -> item -> hits
  let matched = 0;
  let ambiguous = 0;
  const unmatchedJe: JeRow[] = [];

  for (const [k, jeRows] of jeByKey) {
    const stripeRows = stripeByKey.get(k);
    if (stripeRows === undefined) {
      unmatchedJe.push(...jeRows);
      continue;
    }
    const items = new Set(jeRows.map((r) => r.item));
    const prods = new Set(stripeRows.map((l) => String(l['productId'] ?? '')));

    // One item and one product on both sides, or the pairing is not evidence.
    if (items.size !== 1 || prods.size !== 1) {
      ambiguous += jeRows.length;
      continue;
    }
    const item = [...items][0]!;
    const product = [...prods][0]!;
    const byItem = pairs.get(product) ?? new Map<string, number>();
    byItem.set(item, (byItem.get(item) ?? 0) + jeRows.length);
    pairs.set(product, byItem);
    matched += jeRows.length;
  }

  console.log(`\n  matched on (customer, gross)    ${matched}`);
  console.log(`  ambiguous, excluded             ${ambiguous}`);
  console.log(`  journal rows with no Stripe line ${unmatchedJe.length}`);

  // ── result ─────────────────────────────────────────────────────────────────
  console.log('\n' + '─'.repeat(74));
  console.log('  DERIVED MAPPING');
  console.log('─'.repeat(74));

  const rows = [...pairs.entries()].sort(
    (a, b) => [...b[1].values()].reduce((x, y) => x + y, 0) - [...a[1].values()].reduce((x, y) => x + y, 0),
  );

  for (const [product, byItem] of rows) {
    const votes = [...byItem.entries()].sort((a, b) => b[1] - a[1]);
    const total = votes.reduce((s, [, n]) => s + n, 0);
    const [best, bestN] = votes[0]!;
    const clean = votes.length === 1;
    console.log(
      `\n  ${(productName.get(product) || '(deleted from Stripe)').padEnd(46)} ${product}`,
    );
    console.log(
      `    → ${best}   ${clean ? '✓' : '⚠ CONFLICT'}   ${bestN}/${total} rows agree`,
    );
    if (!clean) {
      for (const [item, n] of votes.slice(1)) console.log(`       also saw ${item} (${n} rows)`);
    }
  }

  // ── what the journal used that we could not place ──────────────────────────
  const unplaced = new Map<string, number>();
  for (const r of unmatchedJe) unplaced.set(r.item, (unplaced.get(r.item) ?? 0) + 1);
  if (unplaced.size > 0) {
    console.log('\n' + '─'.repeat(74));
    console.log('  ITEM CODES IN THE JOURNAL WITH NO MATCHING STRIPE LINE');
    console.log('─'.repeat(74));
    for (const [item, n] of [...unplaced.entries()].sort((a, b) => b[1] - a[1])) {
      const value = unmatchedJe
        .filter((r) => r.item === item)
        .reduce((s, r) => s + Math.round(r.credit * 100), 0);
      console.log(`  ${item.padEnd(10)} ${String(n).padStart(4)} rows   ${money(value).padStart(14)}`);
    }
    console.log('\n  These are invoices billed outside Dec 29–31, or amounts that were');
    console.log('  grouped differently in the journal than on the Stripe invoice.');
  }

  // ── every item code seen, so nothing is quietly missing ────────────────────
  const allItems = new Set(je.map((r) => r.item));
  const mapped = new Set([...pairs.values()].flatMap((m) => [...m.keys()]));
  const missing = [...allItems].filter((i) => !mapped.has(i));
  console.log('\n' + '─'.repeat(74));
  console.log(`  item codes in the journal : ${[...allItems].sort().join(', ')}`);
  console.log(`  item codes derived        : ${[...mapped].sort().join(', ')}`);
  if (missing.length > 0) console.log(`  ⚠ NOT derived             : ${missing.sort().join(', ')}`);
  console.log();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
