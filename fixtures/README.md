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

## `all-stripe-invoices-dec-2025-utc.csv`

The Stripe "all invoices" export for December 2025 — exported from finance's
own workings file (`Workings - Consero entries Dec 2025 Final.xlsx`, analyzed
3 Aug 2026), where it is the direct source of the AR journal entry. 1,080
invoice rows, all `Invoice Month = Dec-2025`, all USD, ids unique.

What it settles (each verified by reproducing the workings formulas):

- **Amount semantics (Q2, invoice level):** the JE takes net = `Total`,
  discount = `Total Discount Amount`, and **derives** gross as net + discount.
  `Subtotal` is NOT the gross source — the workbook's own check column
  (`d = Subtotal − Discount − Total`) is violated by one December invoice
  (`in_1ScX2UFBnshP8GMFDPYOXYnW`, off by $700), and the legacy entry follows
  the derived value. `Total` being post-discount favors the normalizer's
  `amountIsNet` derivation; line-level confirmation still needs one invoice
  JSON, because the JE is built at invoice-line level.
- **Month key:** `TEXT(Date (UTC), "MMM-YYYY")` — evidence for UTC on the
  Q1 timezone; conflicts with the 30 Jul call, needs one explicit answer.
- **Q6:** the excluded customer is AutoHub's own house account
  (arnaud@autohub.io, invoices `3D65A4DA-*`). Excluded from the AR entry
  only; its settlements still flow through the activity entry.
- **Caution:** the December sums include 8 voided and 2 draft invoices.
  Whether that is intended (or is the error Mohit said ERO corrected) is an
  open question — do not treat inclusion as normative yet.

Predicted totals for the full `Upload JE template Dec Week 5.csv`, computed
from this export (`Date (UTC) ≥ Dec 29`, house account excluded, 90 invoices):
Dr 11001 `87,000.44` / Dr 23000 `35,971.60` / Cr 23000 `122,972.04`. When the
343-line file arrives, these are the acceptance numbers.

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

~~The all-invoices report export~~ — landed 3 Aug 2026 as
`all-stripe-invoices-dec-2025-utc.csv` (see above). The `MEMO` source is
`Date (UTC)`; only the timezone question remains.
