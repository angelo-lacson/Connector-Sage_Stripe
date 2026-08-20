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
- **Month key:** `TEXT(Date (UTC), "MMM-YYYY")` — this was the deciding
  evidence for the Q1 timezone, **ruled UTC on 3 Aug 2026**.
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

## `itemized-activity-dec-2025-utc.csv`

The `Itemized_balance_change_from_ac` tab of finance's Dec-2025 workings
workbook, extracted 20 Aug 2026. 1,070 rows, 51 columns — Stripe's
`balance_change_from_activity.itemized.7` report, which is the same report the
worker requests and `parseItemizedActivityCsv` reads.

This is the activity entry's acceptance gate, and it is the first real evidence
that entry has ever had: until now it was exercised only against
`balance-history-2026-07-25-31.csv`, a different report, from a different month,
whose account provenance is unconfirmed.

`packages/core/test/activity-parity.test.ts` rebuilds the ME JE from these rows
and checks the three control totals stated on the workbook's `Consero entries`
tab:

| | Workbook | Built |
|---|---|---|
| Cr `11001` activity before fees | 1,195,514.66 | 1,195,514.66 ✅ |
| Dr `67010` fees | 19,684.34 | 19,684.34 ✅ |
| Dr `10022` net into the wallet | 1,175,830.32 | 1,175,830.32 ✅ |

**What it caught.** The two Stripe reports name the same thing differently —
`fee` in the itemized report, `stripe_fee` in the balance-history export. The
parser recognised only the second, so all 58 fee rows were skipped: an
unrecognised category is passed over, not rejected. That dropped **$10,297.00**
of fees and overstated the Stripe wallet by exactly the same amount, and it
would never have surfaced without a total to check against. Those rows are
Stripe's own charges — Billing usage, Sigma, and paper-check deposits — with no
customer and no invoice, and their amount sits in `gross` as a negative rather
than in `fee`.

**Extraction notes.** Two artefacts of the xlsx round-trip were corrected so the
file matches what Stripe actually delivers: Excel's date serials were converted
back to ISO dates, and cached doubles were written in shortest round-trip form
(`36.549999999999997` → `36.55`). Fifteen entirely empty columns were dropped.
The preamble row was removed so the header is row 1 and the parser reads it
directly.

## `dec-week5-full.csv`

The complete 343-line reference batch, landed 3 Aug 2026. The full-volume gate in
`packages/core/test/parity.test.ts` is now **live and green: 343/343 lines exact**.

**The totals predicted from the workings workbook matched to the cent** — this file
was the acceptance test for that analysis and it passed:

| | Predicted (2 Aug, from workbook) | Actual |
|---|---|---|
| Dr 11001 net | 87,000.44 | 87,000.44 ✅ |
| Dr 23000 discount | 35,971.60 | 35,971.60 ✅ |
| Cr 23000 gross | 122,972.04 | 122,972.04 ✅ |

Structure confirmed across all 343 rows: 118 `(customer, item, memo)` groups —
85 distinct customers, so a customer may carry several items; 118 net debits, 107
discount debits, 118 gross credits; **11 zero-discount groups emit two lines, not
three**; `net + discount == gross` holds for all 118 with no rounding drift;
28 distinct discount rates from 0% to 53.3% (no global rule); five item codes
(PR-007 188 rows, PR-003 89, PR-008 39, PR-014 24, PR-002 3); single `DATE`
12/31/2025 against memos spanning 12/29–12/31; `LOCATION_ID` 200 and journal
`GL-AR` on every row; `LINE_NO` strictly 1…343.

Two questions moved by this file:
- **Q4:** `REVERSEDATE`, `REFERENCE_NO` and `DOCUMENT` are empty on **all 343
  rows** — confirmed for this batch; whether that holds universally still needs
  finance.
- **Q6:** the house account `cus_IH9PQvVo0O2Gjq` is **absent from the file**,
  independently confirming the workbook's exclusion formula.

Note: `SERVICE_PROVIDER` carries a trailing space on the six "Apple Ford White
Bear Lake " rows. The fixture preserves it byte-for-byte, as the parser does.

### Reconciliation against the invoice export

Grouping both files by `(customer, invoice date)` ties them out **exactly in
total** — JE net `87,000.44` = Σ export `Total`, JE gross `122,972.04` = Σ export
`Subtotal` — with three individual discrepancies worth knowing:

1. **±1¢ item-allocation drift, 2 groups (Q15).** Holler Ford's three item lines
   net `1024.30 + 320.09 + 1024.30 = 2,368.69` against an invoice `Total` of
   `2,368.70`; Rensselaer Honda's net to `2,640.01` against `2,640.00`. Cause:
   each item's discount is rounded independently (`500 × 0.359813 = 179.906 →
   179.91`), so item discounts sum to `1,331.31` where the invoice says
   `1,331.30`. The two drift in opposite directions, which is why the totals
   still match.
2. **One mis-dated row (Q16).** Findlay Lincoln `74.83` sits under `MEMO`
   `12/30/2025`, but its invoice was created `12/29 21:23 UTC` and finalized
   `12/29 22:24 UTC`. No timezone yields 12/30 — it reads as manual keying.
3. Within this window `Subtotal` happens to equal `Total + Discount` for every
   invoice, so the workbook's derive-gross-from-net+discount rule and reading
   `Subtotal` agree here. They diverge only on the one anomalous December
   invoice, which falls outside Dec 29–31.

**Consequence for the parity gate:** the full-volume test is *builder-level* —
it reconstructs inputs from the reference file, so it inherits both defects and
reports 343/343. A true end-to-end gate driven from Stripe data would show
**2 known diffs** (the mis-dated row's memo, and one 1¢ split), and that is the
expected result, not a regression.

## Still needed

**One Stripe invoice JSON** — now the single remaining blocker on the amount
contract. The workbook settled the *invoice-level* question (net = `Total`,
discount = `Total Discount Amount`); what is still unverified is whether the
API's per-line `amount` is pre- or post-discount, which matters because the JE
is built at invoice-line level (118 lines from 90 invoices). Three candidate
invoices identified from the December export:
`in_1SkWdlFBnshP8GMF878cbEXM` (1395 = 950 + 445, Castle Mazda),
`in_1SkWdYFBnshP8GMF01D6KlZ4` (same shape), and
`in_1SjsD3FBnshP8GMFHtxuQREo` (1999 = 999.50 + 999.50, paid).

~~The all-invoices report export~~ — landed 3 Aug 2026 as
`all-stripe-invoices-dec-2025-utc.csv` (see above). `MEMO` = `Date (UTC)`,
read in UTC; Q1 fully closed.
