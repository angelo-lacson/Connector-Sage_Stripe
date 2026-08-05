/**
 * Print the exact Intacct payload we would send, without sending it.
 *
 * The point of this script is the conversation with whoever configures the
 * target Intacct company: instead of describing our request in prose, hand them
 * the real JSON body plus the list of journals, accounts, dimensions, customers
 * and items it references — so they can tell us what will be rejected *before*
 * we have credentials, rather than after the first 401.
 *
 * Source data is the December reference batch, reconstructed from the legacy
 * upload file by grouping on (customer, item, memo). That means this prints the
 * same 343 lines the parity gate checks, so what you see here is what we post.
 *
 *   npm run payload:dump                    # requirements + a 3-line sample
 *   npm run payload:dump -- --full          # every line
 *   npm run payload:dump -- --lines 12
 *   npm run payload:dump -- --service-provider SERVICE_PROVIDER
 *   npm run payload:dump -- --out /tmp/payload.json
 *
 * Nothing here touches the network. There is no client, no token, no endpoint.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  buildArInvoiceJournal,
  ERO_AUTOHUB_PROFILE,
  parseLegacyTemplate,
  type ArInvoiceLineInput,
  type LegacyTemplateRow,
  type TenantProfile,
} from '@stripe-sage/core';
import { toJournalEntryPayload } from '@stripe-sage/intacct';

const fixture = (name: string) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));

interface Options {
  readonly full: boolean;
  readonly lines: number;
  readonly serviceProviderField?: string;
  readonly out?: string;
}

function parseArgs(argv: readonly string[]): Options {
  const at = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i === -1 ? undefined : argv[i + 1];
  };
  const lines = Number(at('--lines') ?? 3);
  if (!Number.isInteger(lines) || lines < 1) {
    throw new Error(`--lines must be a positive integer, got ${String(at('--lines'))}`);
  }
  return {
    full: argv.includes('--full'),
    lines,
    ...(at('--service-provider') !== undefined
      ? { serviceProviderField: at('--service-provider')! }
      : {}),
    ...(at('--out') !== undefined ? { out: at('--out')! } : {}),
  };
}

/** Group reference rows back into the invoice lines that produced them. */
function reconstructInputs(reference: readonly LegacyTemplateRow[]): ArInvoiceLineInput[] {
  const groups = new Map<
    string,
    { row: LegacyTemplateRow; net: number; discount: number; gross: number }
  >();

  for (const row of reference) {
    const key = [row.customerId, row.itemCode, row.memo].join(' ');
    const g = groups.get(key) ?? { row, net: 0, discount: 0, gross: 0 };
    if (row.accountNo === ERO_AUTOHUB_PROFILE.arAccount) g.net += row.debitCents ?? 0;
    else if (row.creditCents !== null) g.gross += row.creditCents;
    else g.discount += row.debitCents ?? 0;
    groups.set(key, g);
  }

  return [...groups.values()].map((g, i) => ({
    stripeInvoiceId: `in_dec_${String(i + 1)}`,
    stripeLineId: `il_dec_${String(i + 1)}`,
    customerId: g.row.customerId,
    customerName: g.row.serviceProvider,
    itemCode: g.row.itemCode,
    invoiceDate: g.row.memo,
    grossCents: g.gross,
    discountCents: g.discount,
  }));
}

function money(cents: number): string {
  return (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2 });
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));

  const path = existsSync(fixture('dec-week5-full.csv'))
    ? fixture('dec-week5-full.csv')
    : fixture('dec-week5-verified-subset.csv');
  const reference = parseLegacyTemplate(readFileSync(path, 'utf8'));
  const inputs = reconstructInputs(reference);

  const tenant: TenantProfile = ERO_AUTOHUB_PROFILE;
  const lines = buildArInvoiceJournal(inputs, {
    postingDate: '2025-12-31',
    description: 'JE to Record AR Stripe invoice Dec 29 to 31',
    tenant,
  });
  const payload = toJournalEntryPayload(lines, {
    serviceProviderField: opts.serviceProviderField,
  });

  const debits = lines.reduce((n, l) => n + (l.debitCents ?? 0), 0);
  const credits = lines.reduce((n, l) => n + (l.creditCents ?? 0), 0);
  const accounts = [...new Set(lines.map((l) => l.accountNo))].sort();
  const items = [...new Set(lines.map((l) => l.itemCode))].sort();
  const customers = [...new Set(lines.map((l) => l.customerId))];

  const out: string[] = [];
  out.push('════════════════════════════════════════════════════════════════════');
  out.push('  Intacct journal-entry payload — DRY RUN, nothing was sent');
  out.push('════════════════════════════════════════════════════════════════════');
  out.push('');
  out.push(`Source file        ${path.split('/').pop() ?? ''}`);
  out.push(`Tenant profile     ${tenant.name}`);
  out.push(`Invoice lines      ${String(inputs.length)}`);
  out.push(`Journal lines      ${String(lines.length)}`);
  out.push(`Debits / credits   ${money(debits)} / ${money(credits)}` +
    (debits === credits ? '   (balanced)' : '   ** UNBALANCED **'));
  out.push('');
  out.push('── What must already exist in the target company ───────────────────');
  out.push(`  Journal           ${tenant.journal}`);
  out.push(`  GL accounts       ${accounts.join(', ')}`);
  out.push(`  Location          ${tenant.locationId}`);
  out.push(`  Item codes        ${items.join(', ')}   (${String(items.length)} distinct)`);
  out.push(`  Customers         ${String(customers.length)} distinct Stripe ids, e.g. ${customers.slice(0, 3).join(', ')}`);
  out.push(`  Custom dimension  ${opts.serviceProviderField ?? '(none — SERVICE_PROVIDER omitted)'}`);
  out.push('');
  out.push('  Customer and item are FIXED dimensions in Intacct: a value with no');
  out.push('  matching record is rejected. Every id above must be present before');
  out.push('  this posts, and a new dealership in Stripe will fail until created.');
  out.push('');
  out.push('── Endpoint we would call ──────────────────────────────────────────');
  out.push('  POST {baseUrl}/objects/general-ledger/journal-entry');
  out.push('  Unverified: whether REST is enabled on the target company, or');
  out.push('  whether we must use the XML Web Services gateway instead.');
  out.push('');

  const body = opts.full
    ? payload
    : { ...payload, lines: payload.lines.slice(0, opts.lines) };
  const label = opts.full
    ? `all ${String(payload.lines.length)} lines`
    : `first ${String(Math.min(opts.lines, payload.lines.length))} of ${String(payload.lines.length)} lines`;
  out.push(`── Request body — ${label} ────────────────────`);
  out.push(JSON.stringify(body, null, 2));

  const text = out.join('\n');
  if (opts.out !== undefined) {
    writeFileSync(opts.out, `${text}\n`, 'utf8');
    console.log(`written to ${opts.out}  (${String(text.length)} bytes)`);
  } else {
    console.log(text);
  }
}

try {
  main();
} catch (error) {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
