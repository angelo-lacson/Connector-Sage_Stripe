/**
 * One-shot sandbox smoke: create ONE AR invoice in Intacct and read it back.
 *
 * This exists to settle the two things unit tests cannot:
 *
 *   1. Are the field names right? They were inferred from what the read-side
 *      parser already accepts back from Intacct — evidence, not proof.
 *   2. Does the response carry the new record key? Cash apply pays against it,
 *      so an invoice we cannot identify is worse than a failed create.
 *
 * Both fail here, on one invoice, instead of in a deploy.
 *
 * **Dry run is the default.** `--live` is required to write, because this posts
 * to a real company. Governance: emsofttech-imp is the approved write target;
 * anything else needs Joshua's approval first.
 *
 * Credentials come from the same place the worker gets them — `APP_SECRET_NAME`
 * in Secrets Manager, or plain env vars, env winning. Nothing is printed.
 *
 *   npx tsx scripts/smoke-ar-invoice.ts                      # payload only
 *   npx tsx scripts/smoke-ar-invoice.ts --live               # creates it
 *   npx tsx scripts/smoke-ar-invoice.ts --live --account 23000 --amount 950
 *   npx tsx scripts/smoke-ar-invoice.ts --live --customer cus_… --item PR-007
 *   npx tsx scripts/smoke-ar-invoice.ts --live --number C0DE1234-0001
 */

import { parseAmountToCents } from '@stripe-sage/core';
import { loadSecrets, pick, require_ } from '@stripe-sage/aws';
import {
  IntacctClient,
  toArInvoicePayload,
  tokenProviderFromConfig,
  type ArInvoiceCreateInput,
} from '@stripe-sage/intacct';

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i === -1 ? undefined : process.argv[i + 1];
}

function isoDaysFromToday(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

async function main(): Promise<void> {
  const live = process.argv.includes('--live');
  const bag = await loadSecrets();

  const dueDays = Number(arg('--due-days') ?? 30);
  if (!Number.isFinite(dueDays) || dueDays < 0) {
    throw new Error(`--due-days must be a non-negative number, got ${String(arg('--due-days'))}`);
  }
  const invoiceDate = arg('--date') ?? isoDaysFromToday(0);

  const input: ArInvoiceCreateInput = {
    customerId: arg('--customer') ?? 'cus_V4236UthgoMmrv',
    invoiceDate,
    dueDate: arg('--due') ?? isoDaysFromToday(dueDays),
    locationId: arg('--location') ?? '200',
    // Honoured only when document sequencing is off; Intacct auto-assigns
    // otherwise. Pass --number to check which applies on this tenant.
    ...(arg('--number') !== undefined ? { invoiceNumber: arg('--number')! } : {}),
    // A recognisable fake, so nothing collides with a real Stripe invoice.
    referenceNumber: arg('--reference') ?? `in_smoke_${String(Date.now())}`,
    description: 'Stripe Sage smoke — AR invoice create',
    lines: [
      {
        itemCode: arg('--item') ?? 'PR-003',
        amountCents: parseAmountToCents(arg('--amount') ?? '950.00'),
        description: invoiceDate,
        // Omit to let Intacct derive it; on this tenant the line's Account is
        // required, so pass 23000 rather than inheriting the 99991 test account.
        glAccountNo: arg('--account') ?? '23000',
      },
    ],
  };

  const baseUrl = pick(bag, 'INTACCT_BASE_URL', 'https://api.intacct.com/ia/api/v1')!;

  console.log('── Request body ────────────────────────────────────────────────');
  console.log(JSON.stringify(toArInvoicePayload(input), null, 2));
  console.log();
  console.log(`POST ${baseUrl}/objects/accounts-receivable/invoice`);
  console.log();

  if (!live) {
    console.log('DRY RUN — nothing was sent. Re-run with --live to create it.');
    return;
  }

  const tokenProvider = tokenProviderFromConfig({
    baseUrl,
    clientId: pick(bag, 'INTACCT_CLIENT_ID'),
    clientSecret: pick(bag, 'INTACCT_CLIENT_SECRET'),
    username: pick(bag, 'INTACCT_USERNAME'),
    staticAccessToken: pick(bag, 'INTACCT_ACCESS_TOKEN'),
  });
  const client = new IntacctClient({
    baseUrl: require_(bag, 'INTACCT_BASE_URL'),
    tokenProvider,
    dryRun: false,
  });

  console.log('── LIVE — creating the invoice ─────────────────────────────────');
  const result = await client.createArInvoice(input);
  if (!result.posted) {
    console.log('client returned dryRun; nothing was created');
    return;
  }

  console.log(`record key   ${result.intacctRef ?? '(none returned)'}`);
  console.log('raw response');
  console.log(JSON.stringify(result.response, null, 2));

  if (result.intacctRef === undefined) {
    console.log();
    console.log('No record key came back. Cash apply pays against that key, so this');
    console.log('is the shape to fix before anything else — check the raw response above.');
    return;
  }

  // Round-trip: reading it back proves the key is usable, which is the whole
  // reason cash apply can find the invoice later.
  console.log();
  console.log('── Reading it back ─────────────────────────────────────────────');
  const stored = await client.getArInvoice(result.intacctRef);
  console.log(
    JSON.stringify(
      {
        id: stored.id,
        number: stored.number,
        state: stored.state,
        customerId: stored.customerId,
        invoiceDate: stored.invoiceDate,
        locationId: stored.locationId,
        totalAmount: stored.totalAmount,
        lines: stored.lines,
      },
      null,
      2,
    ),
  );

  console.log();
  console.log('── Now check in the Intacct UI ─────────────────────────────────');
  console.log(`  Accounts Receivable → Invoices → ${stored.number}`);
  console.log('  • Posting details tab — which accounts did ARJ debit and credit?');
  console.log('  • An AR aging report — does this invoice appear on it, still open?');
  console.log('  The aging is the acceptance test; an invoice record alone is not.');
}

main().catch((error: unknown) => {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
