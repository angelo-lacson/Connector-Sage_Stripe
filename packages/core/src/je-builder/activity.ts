/**
 * Activity / ME JE — cash hitting Stripe, at customer level, no item.
 *
 *     Cr <arAccount>              gross     (omitted when gross is 0)
 *     Dr <feeAccount>             fee       (omitted when fee is 0)
 *     Dr <stripeBalanceAccount>   net       (net = gross − fee)
 *
 * Sign-swap matches AR credits (Q7): a negative refund gross becomes a debit
 * on 11001. `stripe_fee` rows with no customer emit only the fee and wallet
 * legs. The dummy AR customer is included — Q6 excludes it from GL-AR only.
 *
 * Line order is account blocks, like the AR builder: all 11001, then 67010,
 * then 10022. No accounting significance; it keeps LINE_NO stable.
 */

import {
  JeBuildError,
  type ActivitySettlementInput,
  type ArBatchContext,
  type JournalLine,
} from '../types.js';

export function buildActivityJournal(
  inputs: readonly ActivitySettlementInput[],
  ctx: ArBatchContext,
): JournalLine[] {
  const arLines: Omit<JournalLine, 'lineNo'>[] = [];
  const feeLines: Omit<JournalLine, 'lineNo'>[] = [];
  const walletLines: Omit<JournalLine, 'lineNo'>[] = [];

  for (const input of inputs) {
    validate(input);
    const netCents = input.grossCents - input.feeCents;
    const common = {
      journal: ctx.tenant.journal,
      postingDate: ctx.postingDate,
      description: ctx.description,
      memo: input.createdDate,
      itemCode: '',
      locationId: ctx.tenant.locationId,
      customerId: input.customerId,
      serviceProvider: input.customerName,
    } as const;

    if (input.grossCents !== 0) {
      arLines.push({
        ...common,
        accountNo: ctx.tenant.arAccount,
        ...creditOf(input.grossCents),
        source: {
          invoiceId: input.balanceTransactionId,
          lineId: 'ar',
          leg: 'activity-ar',
        },
      });
    }

    if (input.feeCents !== 0) {
      feeLines.push({
        ...common,
        accountNo: ctx.tenant.feeAccount,
        ...debitOf(input.feeCents),
        source: {
          invoiceId: input.balanceTransactionId,
          lineId: 'fee',
          leg: 'activity-fee',
        },
      });
    }

    if (netCents !== 0) {
      walletLines.push({
        ...common,
        accountNo: ctx.tenant.stripeBalanceAccount,
        ...debitOf(netCents),
        source: {
          invoiceId: input.balanceTransactionId,
          lineId: 'wallet',
          leg: 'activity-wallet',
        },
      });
    }
  }

  const lines = [...arLines, ...feeLines, ...walletLines].map((line, i) => ({
    ...line,
    lineNo: i + 1,
  }));
  assertBalanced(lines);
  return lines;
}

function validate(input: ActivitySettlementInput): void {
  const where = input.balanceTransactionId;
  if (where === '' || where.includes('#')) {
    throw new JeBuildError('JE_INVALID_AMOUNT', `bad balance_transaction_id: ${JSON.stringify(where)}`);
  }
  if (!Number.isInteger(input.grossCents) || !Number.isInteger(input.feeCents)) {
    throw new JeBuildError(
      'JE_INVALID_AMOUNT',
      `${where}: amounts must be integer cents (gross=${String(input.grossCents)}, fee=${String(input.feeCents)})`,
    );
  }
}

function debitOf(cents: number): { debitCents: number | null; creditCents: number | null } {
  if (cents >= 0) return { debitCents: cents, creditCents: null };
  return { debitCents: null, creditCents: -cents };
}

function creditOf(cents: number): { debitCents: number | null; creditCents: number | null } {
  if (cents >= 0) return { debitCents: null, creditCents: cents };
  return { debitCents: -cents, creditCents: null };
}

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
      `activity debits ${String(debits)} != credits ${String(credits)} across ${String(lines.length)} lines`,
    );
  }
}
