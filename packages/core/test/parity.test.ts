/**
 * The acceptance gate: generated JE lines vs the finance team's real upload file.
 *
 * Deliberately has no dependency on AWS, Stripe or Intacct — the builder is pure,
 * so this runs in CI from day one rather than waiting on a deployed pipeline.
 */

import { readFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildArInvoiceJournal } from '../src/je-builder/ar-invoice.js';
import { compareToLegacyTemplate, formatJeDiff } from '../src/parity/je-diff.js';
import { parseLegacyTemplate } from '../src/parity/legacy-template.js';
import type { ArBatchContext, ArInvoiceLineInput } from '../src/types.js';

const fixture = (name: string) =>
  fileURLToPath(new URL(`../../../fixtures/${name}`, import.meta.url));

const ctx: ArBatchContext = {
  postingDate: '2025-12-31',
  description: 'JE to Record AR Stripe invoice Dec 29 to 31',
  locationId: '200',
};

/**
 * The invoice lines that should reproduce `dec-week5-verified-subset.csv`.
 *
 * Hand-derived from the reference file, since the Stripe-side source of these
 * numbers is not yet confirmed (see fixtures/README.md). When a real Stripe
 * invoice export lands, this literal is replaced by normalizer output and the
 * test becomes end-to-end rather than builder-only.
 */
const VERIFIED_SUBSET: readonly ArInvoiceLineInput[] = [
  ['in_1', 'cus_SH9CoQSncoMm6I', 'Castle Mazda Downers Grove', 'PR-007', '2025-12-31', 139500, 44500],
  ['in_2', 'cus_SEYA2yLbPokVPE', 'Castle Volkswagen of Downers Grove', 'PR-007', '2025-12-31', 139500, 44500],
  ['in_3', 'cus_JAcPTdB53OjpwK', 'Laura CDJR', 'PR-003', '2025-12-29', 49500, 9500],
  ['in_4', 'cus_T4Bz1r2AfkABlA', 'Rensselaer Honda', 'PR-007', '2025-12-30', 139500, 27390],
  ['in_5', 'cus_T4Bz1r2AfkABlA', 'Rensselaer Honda', 'PR-003', '2025-12-30', 49500, 9719],
  ['in_6', 'cus_T4Bz1r2AfkABlA', 'Rensselaer Honda', 'PR-008', '2025-12-30', 139500, 27390],
  ['in_7', 'cus_Su0xnQrtuVOian', 'Harrison Ford Mankato', 'PR-007', '2025-12-29', 160000, 45714],
  ['in_8', 'cus_Su0xnQrtuVOian', 'Harrison Ford Mankato', 'PR-003', '2025-12-29', 50000, 14286],
  ['in_9', 'cus_Mt43uXaxredfpI', 'Walser Nissan Wayzata', 'PR-008', '2025-12-29', 100000, 13333],
  ['in_10', 'cus_EThvBjVnNZn4ut', 'Galpin Honda', 'PR-007', '2025-12-30', 199900, 99950],
  ['in_11', 'cus_TcHaARJFVChiFx', 'Pedder Hyundai Of Moreno Valley', 'PR-007', '2025-12-30', 4659, 0],
  ['in_12', 'cus_TcHaARJFVChiFx', 'Pedder Hyundai Of Moreno Valley', 'PR-008', '2025-12-30', 4658, 0],
].map(([id, customerId, customerName, itemCode, invoiceDate, grossCents, discountCents]) => ({
  stripeInvoiceId: id as string,
  stripeLineId: `${id as string}_l1`,
  customerId: customerId as string,
  customerName: customerName as string,
  itemCode: itemCode as string,
  invoiceDate: invoiceDate as string,
  grossCents: grossCents as number,
  discountCents: discountCents as number,
}));

describe('Dec 2025 Week 5 parity — verified subset', () => {
  const reference = parseLegacyTemplate(readFileSync(fixture('dec-week5-verified-subset.csv'), 'utf8'));

  it('parses the legacy template', () => {
    expect(reference).toHaveLength(34);
    expect(reference[0]).toMatchObject({
      journal: 'GL-AR',
      postingDate: '2025-12-31',
      memo: '2025-12-31',
      itemCode: 'PR-007',
      accountNo: '11001',
      debitCents: 95000,
      creditCents: null,
      locationId: '200',
      customerId: 'cus_SH9CoQSncoMm6I',
    });
  });

  it('reference file is internally balanced at 11762.17', () => {
    const debits = reference.reduce((n, r) => n + (r.debitCents ?? 0), 0);
    const credits = reference.reduce((n, r) => n + (r.creditCents ?? 0), 0);
    expect(debits).toBe(1176217);
    expect(credits).toBe(1176217);
  });

  it('generated output matches the reference line for line', () => {
    const generated = buildArInvoiceJournal(VERIFIED_SUBSET, ctx);
    const diff = compareToLegacyTemplate(generated, reference);

    expect(diff.identical, `\n${formatJeDiff(diff)}`).toBe(true);
    expect(diff.matchedLines).toBe(34);
    expect(diff.actualTotals).toEqual(diff.expectedTotals);
  });

  it('reproduces the legacy line ordering and numbering', () => {
    const generated = buildArInvoiceJournal(VERIFIED_SUBSET, ctx);
    expect(generated).toHaveLength(reference.length);
    for (const [i, expectedRow] of reference.entries()) {
      const actual = generated[i]!;
      expect([actual.lineNo, actual.accountNo, actual.debitCents, actual.creditCents]).toEqual([
        expectedRow.lineNo,
        expectedRow.accountNo,
        expectedRow.debitCents,
        expectedRow.creditCents,
      ]);
    }
  });
});

describe('the comparator catches what a balance check cannot', () => {
  const reference = parseLegacyTemplate(readFileSync(fixture('dec-week5-verified-subset.csv'), 'utf8'));

  it('detects a mis-split discount even though the entry still balances', () => {
    // Shift 1.00 from net to discount on Castle Mazda. Debits still equal
    // credits, so JE_UNBALANCED never fires and a totals-only comparison passes
    // — but AR and deferred revenue are both wrong by 1.00.
    const corrupted = VERIFIED_SUBSET.map((l, i) =>
      i === 0 ? { ...l, discountCents: l.discountCents + 100 } : l,
    );
    const generated = buildArInvoiceJournal(corrupted, ctx);

    const debits = generated.reduce((n, l) => n + (l.debitCents ?? 0), 0);
    const credits = generated.reduce((n, l) => n + (l.creditCents ?? 0), 0);
    expect(debits, 'the corrupted entry still balances').toBe(credits);

    const diff = compareToLegacyTemplate(generated, reference);
    expect(diff.actualBalanced).toBe(true);
    expect(diff.identical).toBe(false);
    expect(diff.missing).toHaveLength(2);
    expect(diff.unexpected).toHaveLength(2);
  });

  it('detects a dropped line', () => {
    const generated = buildArInvoiceJournal(VERIFIED_SUBSET.slice(0, -1), ctx);
    const diff = compareToLegacyTemplate(generated, reference);
    expect(diff.identical).toBe(false);
    expect(diff.missing).toHaveLength(2); // the zero-discount pair
    expect(diff.unexpected).toHaveLength(0);
  });

  it('counts duplicate tuples rather than collapsing them', () => {
    // Castle Mazda and Castle Volkswagen share item, date and amounts but differ
    // by customer, so they must not fold together. Duplicate the first line to
    // confirm multiset semantics.
    const generated = buildArInvoiceJournal([...VERIFIED_SUBSET, VERIFIED_SUBSET[0]!], ctx);
    const diff = compareToLegacyTemplate(generated, reference);
    expect(diff.unexpected).toHaveLength(3);
    expect(diff.missing).toHaveLength(0);
  });
});

// Picked up automatically once the complete 343-line file is dropped into
// fixtures/. Skipped rather than failing so the suite stays green until then.
const FULL = fixture('dec-week5-full.csv');
describe.skipIf(!existsSync(FULL))('Dec 2025 Week 5 parity — full 343-line batch', () => {
  it('reference file is balanced and has 343 lines', () => {
    const reference = parseLegacyTemplate(readFileSync(FULL, 'utf8'));
    expect(reference).toHaveLength(343);
    const debits = reference.reduce((n, r) => n + (r.debitCents ?? 0), 0);
    const credits = reference.reduce((n, r) => n + (r.creditCents ?? 0), 0);
    expect(debits).toBe(credits);
    expect(reference.filter((r) => r.accountNo === '11001')).toHaveLength(118);
    expect(reference.filter((r) => r.accountNo === '23000' && r.debitCents !== null)).toHaveLength(107);
    expect(reference.filter((r) => r.accountNo === '23000' && r.creditCents !== null)).toHaveLength(118);
  });
});
