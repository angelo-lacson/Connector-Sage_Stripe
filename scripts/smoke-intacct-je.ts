/**
 * One-shot sandbox smoke: post a $1.00 balanced JE to emsofttech-imp.
 * Uses TEST-ITEM / C-00033 / GJ / 99991 / 99992 / location 100.
 *
 * Usage:
 *   INTACCT_ACCESS_TOKEN=… npx tsx scripts/smoke-intacct-je.ts
 *   INTACCT_ACCESS_TOKEN=… npx tsx scripts/smoke-intacct-je.ts --dry-run
 */
import { IntacctClient, StaticTokenProvider } from '@stripe-sage/intacct';
import type { JournalLine } from '@stripe-sage/core';

const dryRun = process.argv.includes('--dry-run');
const token = process.env['INTACCT_ACCESS_TOKEN']?.trim();
if (!token && !dryRun) {
  console.error('INTACCT_ACCESS_TOKEN is required (unless --dry-run)');
  process.exit(1);
}

const today = new Date().toISOString().slice(0, 10);
const base: Omit<JournalLine, 'lineNo' | 'accountNo' | 'debitCents' | 'creditCents' | 'source'> = {
  journal: 'GJ',
  postingDate: today,
  description: 'Stripe Sage smoke test $1',
  memo: today,
  itemCode: 'TEST-ITEM',
  locationId: '100',
  customerId: 'C-00033',
  serviceProvider: '',
};

const lines: JournalLine[] = [
  {
    ...base,
    lineNo: 1,
    accountNo: '99991',
    debitCents: 100,
    creditCents: null,
    source: { invoiceId: 'smoke', lineId: 'smoke-1', leg: 'ar-net' },
  },
  {
    ...base,
    lineNo: 2,
    accountNo: '99992',
    debitCents: null,
    creditCents: 100,
    source: { invoiceId: 'smoke', lineId: 'smoke-1', leg: 'gross' },
  },
];

const client = new IntacctClient({
  baseUrl: process.env['INTACCT_BASE_URL'] ?? 'https://api.intacct.com/ia/api/v1',
  tokenProvider: new StaticTokenProvider(token ?? ''),
  dryRun,
});

const result = await client.postJournalEntry(lines);
console.log(JSON.stringify(result, null, 2));
