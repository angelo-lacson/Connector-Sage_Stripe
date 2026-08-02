/**
 * Line-level comparison of generated journal lines against the legacy CSV.
 *
 * This is the acceptance gate (design.md T-1/T-2, PRD success metric "within
 * $0.01"). It deliberately compares at line level rather than on totals,
 * because a totals-only check cannot detect the most likely class of bug:
 * account 23000 receives both the gross credit and the discount debit, so a
 * mis-split discount produces a *balanced* entry with AR and deferred revenue
 * both wrong. Only line-level comparison catches that.
 *
 * Comparison is a multiset on (account, side, customer, item, memo, amount).
 * `LINE_NO` is excluded on purpose — line ordering is presentational, and two
 * legitimately identical tuples can appear in one batch (the same customer
 * invoiced twice for the same item on the same day), so duplicates must be
 * counted rather than collapsed.
 */

import { formatCents } from '../money.js';
import type { JournalLine } from '../types.js';
import type { LegacyTemplateRow } from './legacy-template.js';

export interface ComparableLine {
  readonly accountNo: string;
  readonly side: 'debit' | 'credit';
  readonly customerId: string;
  readonly itemCode: string;
  readonly memo: string;
  readonly amountCents: number;
}

export interface Totals {
  readonly debitCents: number;
  readonly creditCents: number;
}

export interface JeDiffResult {
  readonly matchedLines: number;
  /** Present in the reference file, absent from generated output. */
  readonly missing: readonly ComparableLine[];
  /** Present in generated output, absent from the reference file. */
  readonly unexpected: readonly ComparableLine[];
  readonly expectedTotals: Totals;
  readonly actualTotals: Totals;
  readonly expectedBalanced: boolean;
  readonly actualBalanced: boolean;
  readonly identical: boolean;
}

export function compareToLegacyTemplate(
  generated: readonly JournalLine[],
  reference: readonly LegacyTemplateRow[],
): JeDiffResult {
  const actual = generated.map(toComparable);
  const expected = reference.map(toComparable);

  const expectedCounts = tally(expected);
  const actualCounts = tally(actual);

  const missing: ComparableLine[] = [];
  const unexpected: ComparableLine[] = [];
  let matchedLines = 0;

  for (const [key, { line, count }] of expectedCounts) {
    const actualCount = actualCounts.get(key)?.count ?? 0;
    matchedLines += Math.min(count, actualCount);
    for (let i = actualCount; i < count; i++) missing.push(line);
  }
  for (const [key, { line, count }] of actualCounts) {
    const expectedCount = expectedCounts.get(key)?.count ?? 0;
    for (let i = expectedCount; i < count; i++) unexpected.push(line);
  }

  const expectedTotals = sum(expected);
  const actualTotals = sum(actual);

  return {
    matchedLines,
    missing,
    unexpected,
    expectedTotals,
    actualTotals,
    expectedBalanced: expectedTotals.debitCents === expectedTotals.creditCents,
    actualBalanced: actualTotals.debitCents === actualTotals.creditCents,
    identical: missing.length === 0 && unexpected.length === 0,
  };
}

/** Human-readable diff for CI output and the Day-8 finance review. */
export function formatJeDiff(result: JeDiffResult): string {
  const out: string[] = [
    `matched          ${result.matchedLines}`,
    `missing          ${result.missing.length}`,
    `unexpected       ${result.unexpected.length}`,
    `expected totals  Dr ${formatCents(result.expectedTotals.debitCents)} / Cr ${formatCents(result.expectedTotals.creditCents)}${result.expectedBalanced ? '' : '  ** UNBALANCED **'}`,
    `actual totals    Dr ${formatCents(result.actualTotals.debitCents)} / Cr ${formatCents(result.actualTotals.creditCents)}${result.actualBalanced ? '' : '  ** UNBALANCED **'}`,
  ];
  if (result.missing.length > 0) {
    out.push('', 'MISSING (in reference, not generated):', ...result.missing.map(describe));
  }
  if (result.unexpected.length > 0) {
    out.push('', 'UNEXPECTED (generated, not in reference):', ...result.unexpected.map(describe));
  }
  return out.join('\n');
}

function describe(line: ComparableLine): string {
  const side = line.side === 'debit' ? 'Dr' : 'Cr';
  return `  ${side} ${line.accountNo} ${formatCents(line.amountCents).padStart(12)}  ${line.itemCode}  ${line.memo}  ${line.customerId}`;
}

function toComparable(line: JournalLine | LegacyTemplateRow): ComparableLine {
  const isDebit = line.debitCents !== null;
  return {
    accountNo: line.accountNo,
    side: isDebit ? 'debit' : 'credit',
    customerId: line.customerId,
    itemCode: line.itemCode,
    memo: line.memo,
    amountCents: (isDebit ? line.debitCents : line.creditCents) ?? 0,
  };
}

function keyOf(line: ComparableLine): string {
  // NUL delimiter: cannot occur in an account number, customer id, item
  // code, ISO date or integer, so distinct field tuples cannot collide.
  return [line.accountNo, line.side, line.customerId, line.itemCode, line.memo, line.amountCents].join(
    '\u0000',
  );
}

function tally(lines: readonly ComparableLine[]): Map<string, { line: ComparableLine; count: number }> {
  const counts = new Map<string, { line: ComparableLine; count: number }>();
  for (const line of lines) {
    const key = keyOf(line);
    const existing = counts.get(key);
    if (existing) existing.count++;
    else counts.set(key, { line, count: 1 });
  }
  return counts;
}

function sum(lines: readonly ComparableLine[]): Totals {
  let debitCents = 0;
  let creditCents = 0;
  for (const line of lines) {
    if (line.side === 'debit') debitCents += line.amountCents;
    else creditCents += line.amountCents;
  }
  return { debitCents, creditCents };
}
