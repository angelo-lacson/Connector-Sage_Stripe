/**
 * Balance-control JE — only when Stripe's books do not tie and finance has
 * named a contra account. Otherwise the residual is stored, not posted.
 *
 * Residual (signed payouts): starting + activity + payouts − ending.
 * A positive residual means Stripe's ending is short of the identity, so we
 * credit 10022 (wallet down) and debit the contra. Negative is the reverse.
 *
 * Never touches bank cash (`10000`–`10020`). That is the Mercury/payout JE.
 */

import {
  JeBuildError,
  balanceResidualCents,
  type ArBatchContext,
  type BalanceSummary,
  type JournalLine,
} from '../types.js';

export const DEFAULT_BALANCE_THRESHOLD_CENTS = 1;

export function buildBalanceControlJournal(
  summary: BalanceSummary,
  ctx: ArBatchContext,
  opts: { readonly thresholdCents?: number } = {},
): JournalLine[] {
  const contra = ctx.tenant.balanceContraAccount?.trim() ?? '';
  if (contra === '') {
    throw new JeBuildError(
      'JE_INVALID_AMOUNT',
      'balance-control contra account is unset — store the residual, do not invent a JE',
    );
  }

  const residual = balanceResidualCents(summary);
  const threshold = opts.thresholdCents ?? DEFAULT_BALANCE_THRESHOLD_CENTS;
  if (Math.abs(residual) <= threshold) return [];

  const common = {
    journal: ctx.tenant.journal,
    postingDate: ctx.postingDate,
    description: ctx.description,
    memo: ctx.postingDate,
    itemCode: '',
    locationId: ctx.tenant.locationId,
    customerId: '',
    serviceProvider: '',
  } as const;

  // residual > 0 → ending is short → Cr 10022 / Dr contra
  const wallet = residual > 0
    ? { debitCents: null, creditCents: residual }
    : { debitCents: -residual, creditCents: null };
  const contraSide = residual > 0
    ? { debitCents: residual, creditCents: null }
    : { debitCents: null, creditCents: -residual };

  const lines: JournalLine[] = [
    {
      ...common,
      lineNo: 1,
      accountNo: contra,
      ...contraSide,
      source: { invoiceId: 'balance-control', lineId: 'contra', leg: 'balance-contra' },
    },
    {
      ...common,
      lineNo: 2,
      accountNo: ctx.tenant.stripeBalanceAccount,
      ...wallet,
      source: { invoiceId: 'balance-control', lineId: 'wallet', leg: 'balance-wallet' },
    },
  ];

  const debits = (lines[0]!.debitCents ?? 0) + (lines[1]!.debitCents ?? 0);
  const credits = (lines[0]!.creditCents ?? 0) + (lines[1]!.creditCents ?? 0);
  if (debits !== credits) {
    throw new JeBuildError('JE_UNBALANCED', `balance-control debits ${String(debits)} != credits ${String(credits)}`);
  }
  return lines;
}
