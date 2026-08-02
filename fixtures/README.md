# Fixtures

## `dec-week5-verified-subset.csv`

A 34-line extract of the real `Upload JE template Dec Week 5.csv` (343 lines,
AutoHub, Dec 29–31 2025). Every row here was copied from the source file and its
arithmetic checked by hand: `net + discount == gross` per (customer, item, memo).

It covers the edge cases that matter:

| Case | Customer / item | Amounts |
|---|---|---|
| Ordinary discount | Castle Mazda / PR-007 | `950 + 445 = 1395` |
| Same customer, three items | Rensselaer Honda / PR-007, PR-003, PR-008 | |
| Awkward split (1/7ths) | Harrison Ford Mankato / PR-007 | `1142.86 + 457.14 = 1600` |
| Repeating-decimal split | Walser Nissan Wayzata / PR-008 | `866.67 + 133.33 = 1000` |
| 50% discount | Galpin Honda / PR-007 | `999.50 + 999.50 = 1999` |
| **Zero discount** (no 23000 debit line) | Pedder Hyundai / PR-007, PR-008 | `46.59`, `46.58` |

Totals: Dr `11762.17` / Cr `11762.17`.

## `balance-history-2026-07-25-31.csv`

A Stripe balance-history export, Jul 25–31 2026 (203 rows: 120 ACH `payment`,
74 card `charge`, 4 paper-check `stripe_fee`, 5 `payout`). **Account provenance
unconfirmed** — received without an account label; confirm whether it is
AutoHub's or TotalUptime's before treating its invoice numbering or fee mix as
representative.

This is the first real sample for the two entries the mapping spec lists as
out of scope with no sample file (§8): the **activity summary** and the
**bank payout** JE. What it establishes:

- The `Transfer` column groups each transaction to its `po_*` payout, and the
  three payouts fully inside the window tie to the penny: sum of member nets
  equals the payout amount (41,479.67 / 28,600.10 / 36,592.05).
- Card fees are mostly 2.9% + $0.30 but two rows are 3.4% + $0.30, and one
  ACH payment carries the 0.8%-capped-$5 fee — fee amounts must be read per
  row, never derived from a rate.
- Paper-check `stripe_fee` rows have no invoice reference and net into the
  payout; their GL treatment (fee account, no AR relief) needs finance
  confirmation.
- `Available On` lags `Created` by 2 days (cards) or 4 (ACH) — relevant to
  batch windowing if any entry keys off availability rather than creation.

## Still needed

**`dec-week5-full.csv`** — the complete 343-line file. Drop it in and
`packages/core/test/parity.test.ts` will pick it up automatically; the subset test
stays as a fast unit check. Until then the parity gate is proven on structure and
edge cases, not on full volume.

**One Stripe invoice JSON** for a customer in the table above (Rensselaer Honda
or Galpin Honda preferred). Needed to establish where `grossCents` and
`discountCents` actually come from — line `amount` plus `discount_amounts[]`, or
separate negative lines as in the TotalUptime data. Until this lands, the
builder's *input contract* is inferred rather than verified.

**The all-invoices report export for Dec 29–31.** Establishes which Stripe
timestamp the `MEMO` column corresponds to (`created`, `finalized_at`, or
`period_start`) and therefore how batch windows are drawn.
