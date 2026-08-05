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
import type { LegacyTemplateRow } from '../src/parity/legacy-template.js';
import { ERO_AUTOHUB_PROFILE } from '../src/types.js';
import type { ArBatchContext, ArInvoiceLineInput } from '../src/types.js';

const fixture = (name: string) =>
  fileURLToPath(new URL(`../../../fixtures/${name}`, import.meta.url));

const ctx: ArBatchContext = {
  postingDate: '2025-12-31',
  description: 'JE to Record AR Stripe invoice Dec 29 to 31',
  tenant: ERO_AUTOHUB_PROFILE,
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

/**
 * Full-volume gate — the complete 343-line batch, landed 3 Aug 2026.
 *
 * Inputs are reconstructed from the reference file itself by grouping on
 * `(customer, item, memo)`: the `11001` debit is net, the `23000` debit is the
 * discount, the `23000` credit is gross. That makes this a **builder** gate,
 * not an end-to-end one — it proves the builder reproduces all 118 real
 * invoice lines (28 distinct discount rates, 11 zero-discount cases, five item
 * codes, three memo dates) with correct account assignment, line-omission and
 * balance. It does *not* prove the Stripe-side derivation of those amounts;
 * that needs the invoice JSON (Q2 at line level).
 *
 * The acceptance totals asserted below were predicted from finance's Dec-2025
 * workings workbook *before* this file arrived, and matched to the cent.
 *
 * Because inputs come from the reference file, this test inherits two known
 * defects in it and still reports 343/343 (see fixtures/README.md): one row
 * dated a day later than its invoice's UTC created date (Q16), and two
 * invoices whose item-level discount rounding drifts ±1¢ from the invoice
 * total (Q15). An end-to-end gate driven from Stripe data should therefore
 * show 2 diffs against this file — expected, not a regression.
 */
const FULL = fixture('dec-week5-full.csv');
describe.skipIf(!existsSync(FULL))('Dec 2025 Week 5 parity — full 343-line batch', () => {
  const reference = parseLegacyTemplate(readFileSync(FULL, 'utf8'));

  it('reference file is balanced and has 343 lines', () => {
    expect(reference).toHaveLength(343);
    const debits = reference.reduce((n, r) => n + (r.debitCents ?? 0), 0);
    const credits = reference.reduce((n, r) => n + (r.creditCents ?? 0), 0);
    expect(debits).toBe(credits);
    expect(reference.filter((r) => r.accountNo === '11001')).toHaveLength(118);
    expect(reference.filter((r) => r.accountNo === '23000' && r.debitCents !== null)).toHaveLength(107);
    expect(reference.filter((r) => r.accountNo === '23000' && r.creditCents !== null)).toHaveLength(118);
  });

  it('matches the totals predicted from the workings workbook', () => {
    const sum = (pred: (r: LegacyTemplateRow) => boolean, side: 'debitCents' | 'creditCents') =>
      reference.filter(pred).reduce((n, r) => n + (r[side] ?? 0), 0);

    expect(sum((r) => r.accountNo === '11001', 'debitCents')).toBe(8_700_044);
    expect(sum((r) => r.accountNo === '23000', 'debitCents')).toBe(3_597_160);
    expect(sum((r) => r.accountNo === '23000', 'creditCents')).toBe(12_297_204);
  });

  it('reproduces all 343 lines exactly', () => {
    const inputs = reconstructInputs(reference);
    expect(inputs).toHaveLength(118);
    expect(inputs.filter((i) => i.discountCents === 0)).toHaveLength(11);

    const diff = compareToLegacyTemplate(buildArInvoiceJournal(inputs, ctx), reference);
    expect(diff.identical, formatJeDiff(diff)).toBe(true);
    expect(diff.matchedLines).toBe(343);
    expect(diff.actualTotals).toEqual(diff.expectedTotals);
  });
});

/** Group reference rows back into the invoice lines that produced them. */
function reconstructInputs(reference: readonly LegacyTemplateRow[]): ArInvoiceLineInput[] {
  const groups = new Map<string, { row: LegacyTemplateRow; net: number; discount: number; gross: number }>();

  for (const row of reference) {
    const key = [row.customerId, row.itemCode, row.memo].join(' ');
    const group = groups.get(key) ?? { row, net: 0, discount: 0, gross: 0 };
    if (row.accountNo === '11001') group.net += row.debitCents ?? 0;
    else if (row.creditCents !== null) group.gross += row.creditCents;
    else group.discount += row.debitCents ?? 0;
    groups.set(key, group);
  }

  return [...groups.values()].map((g, i) => ({
    stripeInvoiceId: `in_full_${String(i + 1)}`,
    stripeLineId: `il_full_${String(i + 1)}`,
    customerId: g.row.customerId,
    customerName: g.row.serviceProvider,
    itemCode: g.row.itemCode,
    invoiceDate: g.row.memo,
    grossCents: g.gross,
    discountCents: g.discount,
  }));
}
