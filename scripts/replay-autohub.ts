/**
 * Run AutoHub's real invoices through the connector without posting anything.
 *
 * This is stage 1 of the shadow test: every payload the connector *would* send
 * to Intacct, computed from production data, with nothing written to Stripe or
 * Sage. What comes out is compared against finance's closed books.
 *
 * It runs the **production path** — `runArSubledgerInvoice` → the same
 * normaliser, the same builder, the same poster in dry-run — not a
 * reimplementation. A bug here is a bug in production too, which is the point.
 *
 *   npm run autohub:replay -- --from 2026-06-01 --to 2026-08-01
 *   npm run autohub:replay -- --from 2025-12-29 --to 2026-01-01   # the month we can check
 *   npm run autohub:replay -- --from 2026-06-01 --to 2026-08-01 --csv out.csv
 *
 * Source is the pulled copy in DynamoDB, never Stripe directly, so this can be
 * re-run as often as the mapping changes without touching AutoHub's account.
 */

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  amountIsGross,
  amountIsNet,
  ERO_AUTOHUB_PROFILE,
  InMemoryPostingLedger,
  invoiceDateOfUtc,
  NormalizeError,
  postPaidAndOpenOnly,
  runArSubledgerInvoice,
  type ArSubledgerCreateResult,
  type ArSubledgerInvoiceDraft,
  type StripeInvoice,
} from '@stripe-sage/core';

const TABLE = process.env['AUTOHUB_TABLE'] ?? 'stripe-sage-dev-autohub';
const MAP_FILE = fileURLToPath(new URL('../fixtures/autohub-item-map.json', import.meta.url));

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

function loadItemMap(): Map<string, string> {
  const raw = JSON.parse(readFileSync(MAP_FILE, 'utf8')) as Record<string, string>;
  return new Map(Object.entries(raw).filter(([k]) => !k.startsWith('_')));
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
  const at = (flag: string): string | undefined => {
    const i = process.argv.indexOf(flag);
    return i === -1 ? undefined : process.argv[i + 1];
  };
  const from = at('--from') ?? '2026-06-01';
  const to = at('--to') ?? '2026-08-01';
  const csvOut = at('--csv');
  // Q2 is settled by data, not preference — this flag exists so both answers
  // can be run against a month whose true total is already known.
  const derivationName = at('--derivation') ?? 'net';
  // Mohit's 25 Aug scope: discounts on their own lines against a discount GL.
  // Unset keeps the netted presentation, exactly as the worker does.
  const discountAccount = at('--discount-account');
  const amountDerivation = derivationName === 'gross' ? amountIsGross : amountIsNet;

  const itemMap = loadItemMap();
  const stored = await queryAll('INVOICE', from, to);

  // `raw` is the complete Stripe object, so this is the same shape a webhook
  // delivers. No reconstruction, no guessing at fields we did not store.
  const invoices: StripeInvoice[] = stored.map((row) => JSON.parse(String(row['raw'])) as StripeInvoice);

  console.log('═'.repeat(74));
  console.log(`  Replay — AutoHub ${from} to ${to} (UTC), DRY RUN`);
  console.log('═'.repeat(74));
  console.log(`  invoices from the pull   ${invoices.length}`);
  console.log(`  item map entries         ${itemMap.size}`);
  console.log(`  amount derivation        ${derivationName}  (AMOUNT_DERIVATION=${derivationName})`);
  console.log(`  status rule              paid-and-open`);
  console.log(`  discount presentation    ${discountAccount === undefined ? 'netted into revenue' : `separate lines -> ${discountAccount}`}`);
  console.log();

  const drafts: ArSubledgerInvoiceDraft[] = [];
  const skipped: string[] = [];
  const unmapped: { id: string; message: string }[] = [];
  const failed: { id: string; message: string }[] = [];

  const capture = {
    async create(draft: ArSubledgerInvoiceDraft): Promise<ArSubledgerCreateResult> {
      drafts.push(draft);
      return { created: false, payload: draft };
    },
  };

  for (const invoice of invoices) {
    try {
      const outcome = await runArSubledgerInvoice(invoice, {
        normalize: {
          itemMap,
          amountDerivation,
          invoiceDateOf: invoiceDateOfUtc,
          invoiceStatusRule: postPaidAndOpenOnly,
        },
        tenant: ERO_AUTOHUB_PROFILE,
        ...(discountAccount !== undefined ? { discountAccount } : {}),
        // Fresh per run: a dry run releases its claims, so nothing persists.
        ledger: new InMemoryPostingLedger(),
        poster: capture,
      });
      if (outcome.reason === 'skipped') skipped.push(invoice.id);
    } catch (error) {
      if (error instanceof NormalizeError && error.code === 'NORM_UNMAPPED_ITEM') {
        unmapped.push({ id: invoice.id, message: error.message });
      } else {
        failed.push({ id: invoice.id, message: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  // ── what the connector would post ──────────────────────────────────────────
  const lines = drafts.flatMap((d) => d.lines);
  const total = lines.reduce((sum, l) => sum + l.amountCents, 0);

  console.log('─'.repeat(74));
  console.log('  WHAT WOULD POST');
  console.log('─'.repeat(74));
  console.log(`  AR invoices            ${drafts.length}`);
  console.log(`  lines                  ${lines.length}`);
  console.log(`  total (net)            ${money(total)}`);
  console.log(`  → Dr ${ERO_AUTOHUB_PROFILE.arAccount}  ${money(total)}`);
  console.log(`  → Cr 23000  ${money(total)}   (Intacct derives this from the item)`);

  if (discountAccount !== undefined) {
    const gross = lines.filter((l) => l.kind !== 'discount').reduce((s2, l) => s2 + l.amountCents, 0);
    const disc = lines.filter((l) => l.kind === 'discount').reduce((s2, l) => s2 - l.amountCents, 0);
    console.log(`\n  presented as:`);
    console.log(`    Cr revenue (gross)   ${money(gross)}`);
    console.log(`    Dr ${discountAccount} (discount)  ${money(disc)}`);
    console.log(`    Dr 11001 (net)       ${money(gross - disc)}`);
  }

  const byItem = new Map<string, { n: number; cents: number }>();
  for (const l of lines) {
    const cur = byItem.get(l.itemCode) ?? { n: 0, cents: 0 };
    byItem.set(l.itemCode, { n: cur.n + 1, cents: cur.cents + l.amountCents });
  }
  console.log('\n  by item code:');
  for (const [item, v] of [...byItem.entries()].sort((a, b) => b[1].cents - a[1].cents)) {
    console.log(`    ${item.padEnd(10)} ${String(v.n).padStart(5)} lines  ${money(v.cents).padStart(16)}`);
  }

  // ── what did not post, and why ─────────────────────────────────────────────
  console.log('\n' + '─'.repeat(74));
  console.log('  NOT POSTED');
  console.log('─'.repeat(74));
  console.log(`  skipped by rules       ${skipped.length}   (status rule, excluded customer, zero total)`);
  console.log(`  unmapped item          ${unmapped.length}   ${unmapped.length === 0 ? '✓' : '⚠ these need a mapping'}`);
  console.log(`  errored                ${failed.length}   ${failed.length === 0 ? '✓' : '⚠'}`);

  for (const u of unmapped.slice(0, 5)) console.log(`    ${u.id}  ${u.message}`);
  for (const f of failed.slice(0, 5)) console.log(`    ${f.id}  ${f.message}`);

  console.log(
    `\n  accounted for: ${drafts.length} posted + ${skipped.length} skipped + ${unmapped.length} unmapped + ` +
      `${failed.length} errored = ${drafts.length + skipped.length + unmapped.length + failed.length} of ${invoices.length}`,
  );

  // ── per-invoice detail, for the line-by-line comparison ────────────────────
  if (csvOut !== undefined) {
    const rows = ['stripe_invoice_id,invoice_number,customer_id,invoice_date,due_date,item_code,amount_cents,memo'];
    for (const d of drafts) {
      for (const l of d.lines) {
        const memo = String(l.description ?? '').replace(/[",\n]/g, ' ');
        rows.push(
          [d.stripeInvoiceId, d.invoiceNumber ?? '', d.customerId, d.invoiceDate, d.dueDate, l.itemCode, l.amountCents, memo].join(','),
        );
      }
    }
    writeFileSync(csvOut, `${rows.join('\n')}\n`);
    console.log(`\n  wrote ${rows.length - 1} lines to ${csvOut}`);
  }
  console.log();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
