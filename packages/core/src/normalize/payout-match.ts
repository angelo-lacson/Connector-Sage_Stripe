/**
 * Stripe payout ↔ Mercury deposit matching (PRD §8.1.3).
 *
 * A bank JE is allowed only after a confirmed match. Unmatched payouts stay
 * `pending_match`. The default needle is `STRIPE` (case-insensitive substring).
 * Emergence sandbox Checking ••1996 has no Stripe-named dummy row.
 *
 * One deposit cannot cover two payouts. Closest arrival/posted date wins
 * when several deposits share an amount.
 */

import type { MercuryDeposit, PayoutMatch, StripePayoutInput } from '../types.js';

export const DEFAULT_COUNTERPARTY_NEEDLE = 'STRIPE';
export const DEFAULT_DATE_SLACK_DAYS = 3;

export interface PayoutMatchOptions {
  readonly counterpartyNeedle?: string;
  readonly dateSlackDays?: number;
}

export interface PayoutMatchResult {
  readonly matched: readonly PayoutMatch[];
  readonly pendingMatch: readonly StripePayoutInput[];
}

export function matchPayoutsToDeposits(
  payouts: readonly StripePayoutInput[],
  deposits: readonly MercuryDeposit[],
  opts: PayoutMatchOptions = {},
): PayoutMatchResult {
  const needle = (opts.counterpartyNeedle ?? DEFAULT_COUNTERPARTY_NEEDLE).trim().toLowerCase();
  const slack = opts.dateSlackDays ?? DEFAULT_DATE_SLACK_DAYS;
  const unused = deposits.filter((row) => counterpartyHits(row.counterparty, needle));
  const taken = new Set<string>();
  const matched: PayoutMatch[] = [];
  const pendingMatch: StripePayoutInput[] = [];

  const ordered = [...payouts].sort((a, b) => a.arrivalDate.localeCompare(b.arrivalDate) || a.payoutId.localeCompare(b.payoutId));
  for (const payout of ordered) {
    const candidate = closestDeposit(payout, unused, taken, slack);
    if (candidate === undefined) {
      pendingMatch.push(payout);
      continue;
    }
    taken.add(candidate.depositId);
    matched.push({ payout, deposit: candidate });
  }

  return { matched, pendingMatch };
}

function counterpartyHits(counterparty: string, needle: string): boolean {
  if (needle === '') return true;
  return counterparty.toLowerCase().includes(needle);
}

function closestDeposit(
  payout: StripePayoutInput,
  deposits: readonly MercuryDeposit[],
  taken: ReadonlySet<string>,
  slackDays: number,
): MercuryDeposit | undefined {
  let best: MercuryDeposit | undefined;
  let bestDays = Number.POSITIVE_INFINITY;
  for (const deposit of deposits) {
    if (taken.has(deposit.depositId)) continue;
    if (deposit.amountCents !== payout.amountCents) continue;
    const days = dayDelta(payout.arrivalDate, deposit.postedDate);
    if (days === undefined || days > slackDays) continue;
    if (days < bestDays || (days === bestDays && (best === undefined || deposit.depositId < best.depositId))) {
      best = deposit;
      bestDays = days;
    }
  }
  return best;
}

function dayDelta(a: string, b: string): number | undefined {
  const left = Date.parse(`${a}T00:00:00.000Z`);
  const right = Date.parse(`${b}T00:00:00.000Z`);
  if (!Number.isFinite(left) || !Number.isFinite(right)) return undefined;
  return Math.abs(left - right) / 86_400_000;
}
