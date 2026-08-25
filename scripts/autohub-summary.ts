/**
 * Summarise the pulled AutoHub data — what a month actually contains, and which
 * products need mapping to Sage items.
 *
 * Reads only from `stripe-sage-<stage>-autohub`. Touches neither Stripe nor Sage.
 *
 *   npm run autohub:summary -- --from 2026-06-01 --to 2026-08-01
 *   npm run autohub:summary -- --from 2026-07-01 --to 2026-08-01
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';

const TABLE = process.env['AUTOHUB_TABLE'] ?? 'stripe-sage-dev-autohub';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

interface Row {
  readonly [key: string]: unknown;
}

/** Walk a GSI partition to exhaustion — the page size is small relative to the
 *  data, and a partial read here would understate a gap. */
async function queryAll(entity: string, from?: string, to?: string): Promise<Row[]> {
  const out: Row[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const res = await db.send(
      new QueryCommand({
        TableName: TABLE,
        IndexName: 'entity-created',
        KeyConditionExpression:
          from !== undefined && to !== undefined
            ? 'entity = :e AND createdUtc BETWEEN :a AND :b'
            : 'entity = :e',
        ExpressionAttributeValues:
          from !== undefined && to !== undefined
            ? { ':e': entity, ':a': from, ':b': to }
            : { ':e': entity },
        ...(start !== undefined ? { ExclusiveStartKey: start } : {}),
      }),
    );
    out.push(...((res.Items ?? []) as Row[]));
    start = res.LastEvaluatedKey;
  } while (start !== undefined);
  return out;
}

const money = (cents: number): string =>
  `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function tally<T>(rows: readonly T[], of: (row: T) => string): [string, number][] {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(of(row), (counts.get(of(row)) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

async function main(): Promise<void> {
  const at = (flag: string): string | undefined => {
    const i = process.argv.indexOf(flag);
    return i === -1 ? undefined : process.argv[i + 1];
  };
  const from = at('--from') ?? '2026-06-01';
  const to = at('--to') ?? '2026-08-01';

  const [invoices, lines, products, customers, creditNotes] = await Promise.all([
    queryAll('INVOICE', from, to),
    queryAll('LINE', from, to),
    queryAll('PRODUCT'),
    queryAll('CUSTOMER'),
    queryAll('CREDITNOTE'),
  ]);

  const productName = new Map(products.map((p) => [String(p['id']), String(p['name'] ?? '')]));
  const customerName = new Map(customers.map((c) => [String(c['id']), String(c['name'] ?? c['email'] ?? '')]));

  console.log('═'.repeat(72));
  console.log(`  AutoHub Stripe — ${from} to ${to} (UTC)`);
  console.log('═'.repeat(72));

  // ── invoices ───────────────────────────────────────────────────────────────
  const total = invoices.reduce((sum, i) => sum + Number(i['total'] ?? 0), 0);
  const paid = invoices.reduce((sum, i) => sum + Number(i['amountPaid'] ?? 0), 0);
  console.log(`\n  invoices            ${invoices.length}`);
  console.log(`  total billed        ${money(total)}`);
  console.log(`  collected           ${money(paid)}`);
  console.log(`  distinct customers  ${new Set(invoices.map((i) => i['customerId'])).size}`);

  console.log('\n  status:');
  for (const [status, n] of tally(invoices, (i) => String(i['status'] ?? '(null)'))) {
    const value = invoices
      .filter((i) => String(i['status'] ?? '(null)') === status)
      .reduce((sum, i) => sum + Number(i['total'] ?? 0), 0);
    console.log(`    ${status.padEnd(20)} ${String(n).padStart(5)}   ${money(value).padStart(15)}`);
  }

  // A partly paid invoice keeps status `open` — Stripe has no partial state —
  // so it only shows up by reading the amounts. T11 is the untested case.
  const partial = invoices.filter(
    (i) => Number(i['amountPaid'] ?? 0) > 0 && Number(i['amountRemaining'] ?? 0) > 0,
  );
  console.log(`\n  partially paid      ${partial.length}   <- invisible in the status column`);

  // ── the mapping requirement ────────────────────────────────────────────────
  console.log('\n' + '─'.repeat(72));
  console.log('  PRODUCTS USED — each needs a Sage item code');
  console.log('─'.repeat(72));
  const byProduct = tally(lines, (l) => String(l['productId'] ?? '(none)'));
  for (const [id, n] of byProduct) {
    const value = lines
      .filter((l) => String(l['productId'] ?? '(none)') === id)
      .reduce((sum, l) => sum + Number(l['amount'] ?? 0), 0);
    console.log(`  ${id.padEnd(24)} ${String(n).padStart(5)} lines  ${money(value).padStart(15)}`);
    console.log(`      ${productName.get(id) ?? '(name not in catalogue)'}`);
  }
  console.log(`\n  ${byProduct.length} distinct products across ${lines.length} lines`);

  const unpriced = lines.filter((l) => l['productId'] === null || l['productId'] === undefined);
  if (unpriced.length > 0) {
    console.log(`  ⚠ ${unpriced.length} lines carry no product — these cannot be mapped`);
  }

  // ── things the connector does not handle ───────────────────────────────────
  console.log('\n' + '─'.repeat(72));
  console.log('  GAPS');
  console.log('─'.repeat(72));
  console.log(`  credit notes        ${creditNotes.length}   (connector ignores these entirely)`);
  const voided = invoices.filter((i) => i['status'] === 'void').length;
  const uncollectible = invoices.filter((i) => i['status'] === 'uncollectible').length;
  console.log(`  voided              ${voided}   (flagged, never acted on)`);
  console.log(`  uncollectible       ${uncollectible}   (flagged, never acted on)`);

  // ── the origin check ───────────────────────────────────────────────────────
  const ours = invoices.filter((i) => typeof i['sageInvoiceId'] === 'string' && i['sageInvoiceId'] !== '');
  console.log(
    `\n  rows we wrote       ${ours.length}   ${ours.length === 0 ? '✓ none — this is all AutoHub' : '⚠ Leg B has touched this account'}`,
  );

  // ── biggest customers, for spot checks ─────────────────────────────────────
  console.log('\n' + '─'.repeat(72));
  console.log('  TOP CUSTOMERS BY VALUE — useful for the manual spot check');
  console.log('─'.repeat(72));
  const perCustomer = new Map<string, number>();
  for (const i of invoices) {
    const id = String(i['customerId']);
    perCustomer.set(id, (perCustomer.get(id) ?? 0) + Number(i['total'] ?? 0));
  }
  for (const [id, value] of [...perCustomer.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)) {
    console.log(`  ${money(value).padStart(14)}   ${id}  ${customerName.get(id) ?? ''}`);
  }
  console.log();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
