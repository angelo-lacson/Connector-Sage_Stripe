-- Landing tables for the AutoHub production Stripe pull (read-only).
--
-- Every table keeps the **complete Stripe object** in `raw` alongside the
-- columns we actually query. Stripe adds fields over time and a fixed column
-- list would drop them silently — `raw` means a question we have not thought of
-- yet is still answerable without pulling AutoHub's account a second time.
--
-- Re-running the pull is safe: every write is an upsert keyed on the Stripe id.

create schema if not exists autohub;

create table if not exists autohub.stripe_products (
  id                text primary key,
  name              text,
  description       text,
  active            boolean,
  created_utc       timestamptz,
  raw               jsonb       not null,
  pulled_at         timestamptz not null default now()
);

create table if not exists autohub.stripe_prices (
  id                text primary key,
  product_id        text,
  nickname          text,
  unit_amount       bigint,
  currency          text,
  type              text,
  active            boolean,
  recurring_interval text,
  created_utc       timestamptz,
  raw               jsonb       not null,
  pulled_at         timestamptz not null default now()
);
create index if not exists stripe_prices_product on autohub.stripe_prices (product_id);

create table if not exists autohub.stripe_customers (
  id                text primary key,
  name              text,
  email             text,
  description       text,
  currency          text,
  delinquent        boolean,
  created_utc       timestamptz,
  raw               jsonb       not null,
  pulled_at         timestamptz not null default now()
);

create table if not exists autohub.stripe_invoices (
  id                        text primary key,
  number                    text,
  customer_id               text,
  customer_name             text,
  customer_email            text,
  status                    text,
  currency                  text,
  subtotal                  bigint,
  total                     bigint,
  amount_due                bigint,
  amount_paid               bigint,
  amount_remaining          bigint,
  -- Q1: `created` is the invoice-date source field, and it is UTC.
  created_utc               timestamptz,
  due_date_utc              timestamptz,
  finalized_at_utc          timestamptz,
  paid_at_utc               timestamptz,
  voided_at_utc             timestamptz,
  marked_uncollectible_at_utc timestamptz,
  collection_method         text,
  billing_reason            text,
  subscription_id           text,
  charge_id                 text,
  payment_intent_id         text,
  -- Set by Leg B on anything it creates. Must be NULL on every AutoHub row;
  -- a value here would mean we are reading something we wrote.
  sage_invoice_id           text,
  line_count                integer,
  raw                       jsonb       not null,
  pulled_at                 timestamptz not null default now()
);
create index if not exists stripe_invoices_created on autohub.stripe_invoices (created_utc);
create index if not exists stripe_invoices_customer on autohub.stripe_invoices (customer_id);
create index if not exists stripe_invoices_status on autohub.stripe_invoices (status);

create table if not exists autohub.stripe_invoice_lines (
  invoice_id        text    not null,
  line_id           text    not null,
  position          integer not null,
  description       text,
  amount            bigint,
  quantity          bigint,
  currency          text,
  -- Older API versions expose `price.id` / `price.product`; newer ones move the
  -- same values under `pricing.price_details`. Both are resolved on the way in.
  price_id          text,
  product_id        text,
  discount_amount   bigint,
  period_start_utc  timestamptz,
  period_end_utc    timestamptz,
  raw               jsonb   not null,
  primary key (invoice_id, line_id)
);
create index if not exists stripe_lines_product on autohub.stripe_invoice_lines (product_id);

-- Credit notes are unhandled by the connector. Pulled only to size that gap
-- with a real number instead of a description.
create table if not exists autohub.stripe_credit_notes (
  id                text primary key,
  invoice_id        text,
  customer_id       text,
  number            text,
  status            text,
  type              text,
  currency          text,
  amount            bigint,
  created_utc       timestamptz,
  raw               jsonb       not null,
  pulled_at         timestamptz not null default now()
);

-- One row per pull, so a later question about provenance has an answer.
create table if not exists autohub.pull_runs (
  id                bigserial primary key,
  started_at        timestamptz not null default now(),
  finished_at       timestamptz,
  range_from_utc    timestamptz,
  range_to_utc      timestamptz,
  stripe_account    text,
  stripe_api_version text,
  counts            jsonb,
  note              text
);
