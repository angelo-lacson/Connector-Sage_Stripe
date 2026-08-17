import {
  JeBuildError,
  type ArBatchContext,
  type ArInvoiceLineInput,
  type JournalLine,
} from '../types.js';

/**
 * AR invoice journal entry — the `GL-AR` batch that replaces the manual
 * "Upload JE template" CSV for the AutoHub (consero) profile.
 *
 * Structure, verified against `Upload JE template Dec Week 5.csv` (343 lines):
 *
 *     Dr <arAccount>              net       <- what the customer owes
 *     Dr <deferredRevenueAccount> discount  <- omitted when the discount is zero
 *     Cr <deferredRevenueAccount> gross
 *
 * Account numbers, journal symbol and location come from `ctx.tenant`, because
 * they differ per Intacct company (see `TenantProfile`).
 *
 * so `net + discount === gross` per (customer, item, invoice date).
 *
 * Note this contradicts `design.md` §7.1, which labels the 11001 debit
 * "net + discount". That is the *sum of both debit lines*, not the AR line —
 * following the spec literally produces an entry out of balance by the discount.
 * Worked example from the template, Castle Mazda / PR-007: 950 + 445 = 1395.
 *
 * Emission order matches the legacy file: all 11001 debits, then all 23000
 * debits, then all 23000 credits. Grouping by account block rather than by
 * invoice keeps `LINE_NO` aligned with the reference CSV, which makes the parity
 * diff readable. It has no accounting significance.
 */
export function buildArInvoiceJournal(
  inputs: readonly ArInvoiceLineInput[],
  ctx: ArBatchContext,
): JournalLine[] {
  const netLines: Omit<JournalLine, 'lineNo'>[] = [];
  const discountLines: Omit<JournalLine, 'lineNo'>[] = [];
  const grossLines: Omit<JournalLine, 'lineNo'>[] = [];

  for (const input of inputs) {
    validate(input);
    const netCents = input.grossCents - input.discountCents;

    const common = {
      journal: ctx.tenant.journal,
      postingDate: ctx.postingDate,
      description: ctx.description,
      memo: input.invoiceDate,
      itemCode: input.itemCode,
      locationId: ctx.tenant.locationId,
      customerId: input.customerId,
      serviceProvider: input.customerName,
    } as const;

    netLines.push({
      ...common,
      accountNo: ctx.tenant.arAccount,
      ...debitOf(netCents),
      source: { invoiceId: input.stripeInvoiceId, lineId: input.stripeLineId, leg: 'ar-net' },
    });

    // A zero-discount line is absent from the legacy file, not present as 0.
    // 11 of the 118 invoice lines in the Dec W5 batch are shaped this way.
    if (input.discountCents > 0) {
      discountLines.push({
        ...common,
        accountNo: ctx.tenant.deferredRevenueAccount,
        debitCents: input.discountCents,
        creditCents: null,
        source: { invoiceId: input.stripeInvoiceId, lineId: input.stripeLineId, leg: 'discount' },
      });
    }

    grossLines.push({
      ...common,
      accountNo: ctx.tenant.deferredRevenueAccount,
      ...creditOf(input.grossCents),
      source: { invoiceId: input.stripeInvoiceId, lineId: input.stripeLineId, leg: 'gross' },
    });
  }

  const lines = [...netLines, ...discountLines, ...grossLines].map((line, i) => ({
    ...line,
    lineNo: i + 1,
  }));

  assertBalanced(lines);
  return lines;
}

function validate(input: ArInvoiceLineInput): void {
  const { grossCents, discountCents, stripeInvoiceId, stripeLineId } = input;
  const where = `${stripeInvoiceId}/${stripeLineId}`;

  if (!Number.isInteger(grossCents) || !Number.isInteger(discountCents)) {
    throw new JeBuildError(
      'JE_INVALID_AMOUNT',
      `${where}: amounts must be integer cents (gross=${grossCents}, discount=${discountCents})`,
    );
  }
  if (discountCents < 0) {
    throw new JeBuildError('JE_INVALID_DISCOUNT', `${where}: discount is negative (${discountCents})`);
  }
  if (grossCents < 0 && discountCents !== 0) {
    throw new JeBuildError(
      'JE_INVALID_DISCOUNT',
      `${where}: credit gross ${grossCents} cannot carry a discount`,
    );
  }
  if (grossCents >= 0 && discountCents > grossCents) {
    throw new JeBuildError(
      'JE_INVALID_DISCOUNT',
      `${where}: discount ${discountCents} exceeds gross ${grossCents}`,
    );
  }
}

/** Positive → debit; negative → credit of the absolute amount (Q7 credits). */
function debitOf(cents: number): { debitCents: number | null; creditCents: number | null } {
  if (cents >= 0) return { debitCents: cents, creditCents: null };
  return { debitCents: null, creditCents: -cents };
}

/** Positive → credit; negative → debit of the absolute amount. */
function creditOf(cents: number): { debitCents: number | null; creditCents: number | null } {
  if (cents >= 0) return { debitCents: null, creditCents: cents };
  return { debitCents: -cents, creditCents: null };
}

/**
 * Belt-and-braces. In integer cents `net = gross - discount` balances by
 * construction, so this should never fire — but an unbalanced JE reaching
 * Intacct is a worse failure than an assertion here.
 *
 * Important: passing this check does NOT mean the entry is correct. Because
 * 23000 carries both the gross credit and the discount debit, a mis-split
 * discount still balances while making AR and deferred revenue both wrong.
 * Only the line-level parity comparison catches that.
 */
function assertBalanced(lines: readonly JournalLine[]): void {
  let debits = 0;
  let credits = 0;
  for (const line of lines) {
    debits += line.debitCents ?? 0;
    credits += line.creditCents ?? 0;
  }
  if (debits !== credits) {
    throw new JeBuildError(
      'JE_UNBALANCED',
      `debits ${debits} != credits ${credits} across ${lines.length} lines`,
    );
  }
}
