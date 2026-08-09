# Stripe → Sage Intacct connector

Replaces a manual weekly process. Today someone downloads Stripe reports,
rebuilds the numbers in Excel, and uploads a journal entry into Sage Intacct by
hand. This service does that from Stripe's events instead.

**Phase 1 covers AutoHub only, and only the accounts-receivable entry** — the
one that records invoices issued. Sage Intacct is the destination; nothing flows
back to Stripe, because AutoHub raises its invoices in Stripe and has no reverse
flow.

## Status

The domain logic is complete and verified. The hosting layer is not built.

| | |
|---|---|
| ✅ **Journal-entry logic** | Reproduces finance's real December batch — **343 of 343 lines exact** |
| ✅ **Normalizer, batching, idempotency, webhook verification, Intacct client** | All implemented and unit-tested |
| ✅ **Dry-run posting** | Produces the exact request body without sending it |
| ✅ **AWS layer** | SAM stack: webhook + worker Lambdas, SQS with a DLQ, two DynamoDB tables, CloudWatch alarms to Slack. Not yet deployed |
| ⏳ **Item mapping** | Blocked: the Stripe product for each Sage item code is not yet confirmed, so no real invoice can be processed |

## How it works

```
Stripe webhook
  → verify signature            @stripe-sage/stripe
  → classify event
  → record against its batch window     EventStore  (port)
      ⋮  accumulates across the week
  → normalize each invoice      @stripe-sage/core
  → guard: every line belongs to this window
  → claim                       PostingLedger  (port)  — never post twice
  → build the journal entry     balanced by construction
  → post, or dry-run            @stripe-sage/intacct
  → mark posted, or release the claims on failure
```

`@stripe-sage/core` is pure: no network, no clock, no database. Everything
external is a port with an in-memory reference implementation, which is why the
entire money pipeline is tested in milliseconds with no AWS account and no
credentials.

### The entry it produces

Per `(customer, item, invoice date)`, up to three lines:

```
Dr  11001  net       what the customer owes
Dr  23000  discount  omitted entirely when zero
Cr  23000  gross
```

so `net + discount = gross`. Worked example — Castle Mazda, `PR-007`:
`950.00 + 445.00 = 1,395.00`.

Revenue recognition is **not** ours: a separate deferred-revenue schedule
releases income from `23000` across each invoice's service period. That is why
this entry credits deferred revenue rather than income.

AutoHub has four monthly entries in total. The other three — activity summary,
bank payout, and balance control — are out of scope here but fully specified in
[docs/mapping-specification.md](docs/mapping-specification.md) §8, derived from
finance's own working file and reproduced to the cent.

## Commands

```bash
npm test                  # 177 tests, including the parity gate
npm run typecheck
npm run lint
npm run parity            # the December batch comparison on its own
npm run payload:dump      # print the exact Intacct request body — sends nothing
npm run build:lambdas     # bundle both handlers into dist/
npm run sam:validate      # lint the CloudFormation template
```

`payload:dump` also lists everything that must already exist in the target Sage
company: the journal, both accounts, the location, five item codes and 85
customer records. Customer and item are validated dimensions in Intacct, so a
value with no matching record is rejected — which makes that list the first
thing to check before a first post.

## Layout

```
packages/core       pure domain logic: money, normalizer, batching, builder,
                    idempotency, event store, parity comparator
packages/intacct    the only package that talks to Sage Intacct
packages/stripe     webhook signature verification and event classification
packages/aws        the only package that imports the AWS SDK: Secrets Manager
                    config, DynamoDB event store and posting ledger, SQS
apps/ingress        webhook Lambda — verify, classify, enqueue
apps/worker         worker Lambda — record invoices, close batch windows
template.yaml       SAM stack
scripts/            operator CLIs and the Lambda bundler
fixtures/           real reference data, with an evidence note per file
docs/               mapping specification and the finance question pack
```

## Deploying

```bash
npm run build:lambdas
sam deploy --guided        # or: sam deploy, using samconfig.toml
```

Two switches are off deliberately and must stay off until the answers land:

- **`DryRun=true`** — the worker builds and validates the real entry, prints the
  payload and writes nothing. Only finance's approval flips it.
- **`BatchScheduleEnabled=false`** — until the Stripe→item mapping is confirmed,
  every invoice fails with `NORM_UNMAPPED_ITEM`, correctly but pointlessly.

Secrets live in one Secrets Manager JSON object named by `APP_SECRET_NAME`;
[secret.example.json](secret.example.json) documents the keys. Environment
variables override stored values, so a stage can be adjusted without touching the
secret. The `TenantJournal`, `TenantArAccount`, `TenantDeferredRevenueAccount` and
`TenantLocationId` parameters default to the December reference file's
identifiers, which belong to **ERO's** Sage company — override them for any other.

## Working rules

- **No live financial writes without explicit approval.** The Intacct client is
  dry-run-first by design, and sandbox posting is the default target.
- **No credentials in Git.** Secrets live in AWS Secrets Manager; webhook
  requests are signature-verified before anything is read.
- **Every rule cites its evidence.** Where a rule comes from the reference file,
  the code says so. Where finance has not answered, the unknown is explicit
  configuration with no default rather than a quiet assumption — see the open
  questions in [docs/mapping-specification.md](docs/mapping-specification.md) §6
  and the provenance notes in [fixtures/README.md](fixtures/README.md).
- **Identifiers are per-tenant.** The journal, accounts and location in the
  December file belong to the company that produced it. They live in a
  `TenantProfile`, so posting elsewhere is configuration, not a code change.

## Caveats worth knowing

The parity gate proves we reproduce the accounting **shape** correctly. It does
not prove the identifiers are valid in whichever Sage company we eventually post
to — that needs a real post, which needs access. Two known differences also cap
line-level parity against the December file: one row dated a day later than its
invoice, and two invoices whose per-item discount rounding drifts a penny from
the invoice total. Both are documented in
[fixtures/README.md](fixtures/README.md).
