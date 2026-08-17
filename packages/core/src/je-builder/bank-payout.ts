/**
 * Bank / payout JE — money leaving Stripe's wallet into Mercury.
 *
 *     Dr <bankAccount>              10000
 *     Cr <stripeBalanceAccount>     10022
 *
 * No customer, no item (PRD §8.1.2). One pair per matched payout. Never posts
 * without a confirmed Mercury match — the orchestrator only calls this with
 * matched rows.
 */

import { JeBuildError, type ArBatchContext, type JournalLine, type PayoutMatch } from '../types.js';

export function buildBankPayoutJournal(
  matches: readonly PayoutMatch[],
  ctx: ArBatchContext,
): JournalLine[] {
  const bank = ctx.tenant.bankAccount?.trim() ?? '';
  if (bank === '') {
    throw new JeBuildError(
      'JE_INVALID_AMOUNT',
      'bank account is unset — do not invent a 10000 JE',
    );
  }

  const lines: JournalLine[] = [];
  for (const match of matches) {
    const cents = match.payout.amountCents;
    if (!Number.isInteger(cents) || cents <= 0) {
      throw new JeBuildError(
        'JE_INVALID_AMOUNT',
        `${match.payout.payoutId}: payout amount must be a positive integer (got ${String(cents)})`,
      );
    }
    const common = {
      journal: ctx.tenant.journal,
      postingDate: ctx.postingDate,
      description: ctx.description,
      memo: `${match.payout.payoutId} ${match.payout.arrivalDate}`,
      itemCode: '',
      locationId: ctx.tenant.locationId,
      customerId: '',
      serviceProvider: '',
    } as const;
    lines.push({
      ...common,
      lineNo: lines.length + 1,
      accountNo: bank,
      debitCents: cents,
      creditCents: null,
      source: { invoiceId: match.payout.payoutId, lineId: 'bank', leg: 'bank-bank' },
    });
    lines.push({
      ...common,
      lineNo: lines.length + 1,
      accountNo: ctx.tenant.stripeBalanceAccount,
      debitCents: null,
      creditCents: cents,
      source: { invoiceId: match.payout.payoutId, lineId: 'wallet', leg: 'bank-wallet' },
    });
  }

  let debits = 0;
  let credits = 0;
  for (const line of lines) {
    debits += line.debitCents ?? 0;
    credits += line.creditCents ?? 0;
  }
  if (debits !== credits) {
    throw new JeBuildError('JE_UNBALANCED', `bank payout debits ${String(debits)} != credits ${String(credits)}`);
  }
  return lines;
}
