/**
 * Assembling the worker's dependencies from configuration.
 *
 * Every unresolved accounting question is a required setting with no code-level
 * default. Where a default is genuinely appropriate it lives in
 * `template.yaml` as a deploy parameter, visible in the diff of a deployment,
 * rather than buried in a `??` here. That is the whole point: nobody should be
 * able to deploy this and silently get an answer finance never gave.
 */

import {
  amountIsGross,
  amountIsNet,
  ERO_AUTOHUB_PROFILE,
  invoiceDateOfUtc,
  isArPostingMode,
  isJeTiming,
  postEveryStatus,
  postPaidAndOpenOnly,
  type AmountDerivation,
  type ArPostingMode,
  type InvoiceStatusRule,
  type JeTiming,
  type NormalizeConfig,
  type TenantProfile,
} from '@stripe-sage/core';
import { ConfigError, pick, require_, type SecretBag } from '@stripe-sage/aws';

/**
 * Settings an operator may change from the dashboard without a deploy.
 *
 * An allowlist, not "any env var": these are the switches the runbook asks
 * people to flip between tests, and nothing else is reachable. Each is
 * validated on write with the same parser the deploy path uses, so a bad value
 * is refused at the dashboard rather than crashing the worker later.
 *
 * `DRY_RUN` is deliberately included. It is the first precondition in every
 * test and the fastest way to stop a runaway — waiting on a five-minute deploy
 * to stop writing to a live ledger is the wrong trade. It is also the setting
 * most worth logging loudly, which `applyOperatorSettings` does.
 */
export const EDITABLE_SETTINGS = [
  'DRY_RUN',
  'AR_POSTING_MODE',
  'JE_TIMING',
  'AR_SUBLEDGER_REVENUE_ACCOUNT',
  'AR_SUBLEDGER_CASH_ACCOUNT',
  'AR_SUBLEDGER_DISCOUNT_ACCOUNT',
  'VOID_ACTION',
  'AR_SUBLEDGER_DUE_DAYS',
  'AR_SUBLEDGER_USE_STRIPE_NUMBER',
  'INVOICE_STATUS_RULE',
  'AMOUNT_DERIVATION',
  'DEMO_DEFAULT_ITEM_CODE',
] as const;
export type EditableSetting = (typeof EDITABLE_SETTINGS)[number];

const EDITABLE = new Set<string>(EDITABLE_SETTINGS);

export function isEditableSetting(name: string): name is EditableSetting {
  return EDITABLE.has(name);
}

/**
 * Reject a value the worker would choke on, at the moment it is saved.
 *
 * Reuses the real parsers rather than duplicating their rules, so the two can
 * never drift: whatever a deploy would refuse, the dashboard refuses too.
 */
export function validateSetting(name: string, value: string): void {
  if (!isEditableSetting(name)) {
    throw new ConfigError(`${name} is not an editable setting`);
  }
  const probe: SecretBag = { [name]: value };
  const saved = process.env[name];
  try {
    delete process.env[name];   // `pick` reads env first; probe the value given
    switch (name) {
      case 'DRY_RUN':
        if (!['true', 'false'].includes(value.trim().toLowerCase())) {
          throw new ConfigError('DRY_RUN must be "true" or "false"');
        }
        break;
      case 'AR_POSTING_MODE': arPostingModeFrom(probe); break;
      case 'JE_TIMING': jeTimingFrom(probe); break;
      case 'INVOICE_STATUS_RULE': statusRuleFrom(probe); break;
      case 'AMOUNT_DERIVATION': amountDerivationFrom(probe); break;
      case 'VOID_ACTION': voidActionFrom(probe); break;
      case 'AR_SUBLEDGER_DUE_DAYS': arSubledgerDueDaysFrom(probe); break;
      case 'AR_SUBLEDGER_USE_STRIPE_NUMBER':
        if (!['true', 'false'].includes(value.trim().toLowerCase())) {
          throw new ConfigError(`${name} must be "true" or "false"`);
        }
        break;
      default:
        break;   // free-text account codes; empty means "unset"
    }
  } finally {
    if (saved !== undefined) process.env[name] = saved;
  }
}

/**
 * The values the worker was deployed with, captured once at cold start.
 *
 * Overrides are applied by writing to `process.env`, because `pick` reads env
 * first and every call site already goes through it — the alternative was
 * threading an overlay through fifteen functions. The snapshot is what makes
 * *removing* an override work: without it a warm container would keep serving a
 * value the operator had already deleted.
 */
const DEPLOYED: Readonly<Record<string, string | undefined>> = Object.freeze(
  Object.fromEntries(EDITABLE_SETTINGS.map((name) => [name, process.env[name]])),
);

/** Apply operator overrides for this invocation. Returns what changed. */
export function applyOperatorSettings(
  overrides: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const applied: Record<string, string> = {};
  for (const name of EDITABLE_SETTINGS) {
    const deployed = DEPLOYED[name];
    const override = overrides?.[name];
    const wanted = override !== undefined && override !== '' ? override : deployed;
    if (wanted === undefined) delete process.env[name];
    else process.env[name] = wanted;
    if (override !== undefined && override !== '' && override !== deployed) {
      applied[name] = override;
    }
  }
  return applied;
}

/** Q2: is Stripe's per-line `amount` pre- or post-discount? */
export function amountDerivationFrom(bag: SecretBag): AmountDerivation {
  const raw = require_(bag, 'AMOUNT_DERIVATION');
  if (raw === 'net') return amountIsNet;
  if (raw === 'gross') return amountIsGross;
  throw new ConfigError(`AMOUNT_DERIVATION must be "net" or "gross", got ${JSON.stringify(raw)}`);
}

/** Q13: do voided and draft invoices post? */
export function statusRuleFrom(bag: SecretBag): InvoiceStatusRule {
  const raw = require_(bag, 'INVOICE_STATUS_RULE');
  if (raw === 'every') return postEveryStatus;
  if (raw === 'paid-and-open') return postPaidAndOpenOnly;
  throw new ConfigError(
    `INVOICE_STATUS_RULE must be "every" or "paid-and-open", got ${JSON.stringify(raw)}`,
  );
}

/** When GL-AR posts for a Stripe invoice. */
export function jeTimingFrom(bag: SecretBag): JeTiming {
  const raw = require_(bag, 'JE_TIMING');
  if (isJeTiming(raw)) return raw;
  throw new ConfigError(
    `JE_TIMING must be "on_finalized", "on_paid", or "weekly_batch", got ${JSON.stringify(raw)}`,
  );
}

/**
 * How a Stripe invoice is recorded: the GL-AR journal, or an AR sub-ledger
 * invoice (Mohit, 19 Aug 2026 — a journal cannot produce an AR aging).
 *
 * Defaults to `journal`, the behaviour that is live today. That default is
 * deliberate: deploying this change must not move a tenant onto a new posting
 * path by accident, because the two modes must never both run.
 */
export function arPostingModeFrom(bag: SecretBag): ArPostingMode {
  const raw = pick(bag, 'AR_POSTING_MODE', 'journal') ?? 'journal';
  if (isArPostingMode(raw)) return raw;
  throw new ConfigError(
    `AR_POSTING_MODE must be "journal" or "subledger", got ${JSON.stringify(raw)}`,
  );
}

/** Terms in days when a Stripe invoice carries no `due_date`. */
export function arSubledgerDueDaysFrom(bag: SecretBag): number {
  const raw = pick(bag, 'AR_SUBLEDGER_DUE_DAYS', '30') ?? '30';
  const days = Number(raw);
  if (!Number.isFinite(days) || days < 0) {
    throw new ConfigError(`AR_SUBLEDGER_DUE_DAYS must be a non-negative number, got ${JSON.stringify(raw)}`);
  }
  return days;
}

/**
 * Revenue/deferred account named on every AR invoice line. Unset means Intacct
 * derives it from the item's posting configuration.
 *
 * Unset is the safer default only if that configuration is right — an item
 * pointed at income rather than deferred revenue produces a clean invoice and a
 * wrong P&L, and nothing downstream would catch it. Confirm with finance, then
 * set this explicitly if the answer is `23000`.
 */
export function arSubledgerRevenueAccountFrom(bag: SecretBag): string | undefined {
  const raw = pick(bag, 'AR_SUBLEDGER_REVENUE_ACCOUNT', '') ?? '';
  return raw.trim() === '' ? undefined : raw.trim();
}

/**
 * Where a discount posts, per Mohit's 25 Aug scope: *"separate line items …
 * posted to the appropriate discount GL rather than being netted into the
 * revenue line."*
 *
 * Unset until finance names the account, and that is deliberate — an unset
 * value keeps today's netted behaviour rather than guessing at an account.
 * Discounts are 26% of AutoHub's gross, so a wrong account here would misstate
 * a quarter of the revenue detail while still balancing.
 */
/**
 * What a Stripe void does to the replicated Sage invoice.
 *
 *   flag     record it, surface it as an operator exception, post nothing.
 *   reverse  reverse the payment (if any) and then the invoice.
 *
 * Mohit specified `reverse` on 25 Aug 2026, and the tenant permits it — but the
 * default stays `flag`. Reversing writes an offsetting document to a real
 * ledger, so switching it on should be somebody's decision on a given day, not
 * a side effect of deploying.
 */
export type VoidAction = 'flag' | 'reverse';

export function voidActionFrom(bag: SecretBag): VoidAction {
  const raw = (pick(bag, 'VOID_ACTION', 'flag') ?? 'flag').trim();
  if (raw === 'flag' || raw === 'reverse') return raw;
  throw new ConfigError(`VOID_ACTION must be "flag" or "reverse", got ${JSON.stringify(raw)}`);
}

export function arSubledgerDiscountAccountFrom(bag: SecretBag): string | undefined {
  const raw = pick(bag, 'AR_SUBLEDGER_DISCOUNT_ACCOUNT', '') ?? '';
  return raw.trim() === '' ? undefined : raw.trim();
}

/**
 * Where cash lands when a Stripe-origin invoice is paid.
 *
 * Unset falls back to the tenant bank account, which is right for Leg B: TUT
 * collects and the money goes to a bank. It is wrong for AutoHub. At the moment
 * a customer pays, the money is in Stripe's wallet, not Mercury — the December
 * workbook is explicit that cash moves in three stages:
 *
 *     invoice raised   ->  11001   owed
 *     customer pays    ->  10022   in Stripe's wallet
 *     Stripe pays out  ->  10000   in the bank
 *
 * Posting payment straight to `10000` skips the middle stage, and the payout
 * entry (`Dr 10000 / Cr 10022`) then books the bank a second time. Set this to
 * `10022` so each stage is recorded once.
 */
export function arSubledgerCashAccountFrom(bag: SecretBag): string | undefined {
  const raw = pick(bag, 'AR_SUBLEDGER_CASH_ACCOUNT', '') ?? '';
  return raw.trim() === '' ? undefined : raw.trim();
}

/**
 * Pass Stripe's invoice number to Sage as the document number.
 *
 * **Does nothing while Intacct document sequencing is configured** — the schema
 * says the number is auto-generated in that case, and it is overridden without
 * an error. Verified on emsofttech-imp 20 Aug 2026: sending
 * `STRIPE-SEQ-TEST-01` produced `INV-01114`.
 *
 * So Mohit's "we can keep the same sequence" (19 Aug) is not achievable this
 * way unless finance turns sequencing off, which affects every AR document in
 * the company. The Stripe link already exists regardless: `referenceNumber`
 * carries the `in_…` id on every invoice we create, which is the traceability
 * he actually asked for at 18:53.
 */
export function arSubledgerUsesStripeNumberFrom(bag: SecretBag): boolean {
  const raw = pick(bag, 'AR_SUBLEDGER_USE_STRIPE_NUMBER', 'false') ?? 'false';
  return raw.trim().toLowerCase() === 'true';
}

/**
 * Q5: Stripe price/product id → Sage item code. Supplied as a JSON object.
 *
 * Empty is allowed and is the current reality — the mapping has not been
 * confirmed. An empty map means the normalizer rejects every line with
 * `NORM_UNMAPPED_ITEM`, which is the correct outcome: loud failure rather than
 * an invented item code on a journal entry.
 */
export function itemMapFrom(bag: SecretBag): Map<string, string> {
  return jsonObjectMap(bag, 'ITEM_MAP_JSON');
}

/**
 * Sage customer id → Stripe `cus_*`. Empty is allowed: then only Sage
 * customers already keyed as `cus_*` (AutoHub's identity) collect.
 */
export function customerMapFrom(bag: SecretBag): Map<string, string> {
  return jsonObjectMap(bag, 'CUSTOMER_MAP_JSON');
}

/**
 * Stripe `cus_*` or Sage customer id → `send_invoice` | `charge_automatically`.
 * Empty defaults every Leg B invoice to `send_invoice` (no auto-charge, no email).
 */
export function collectionMethodMapFrom(bag: SecretBag): Map<string, string> {
  return jsonObjectMap(bag, 'COLLECTION_METHOD_JSON');
}

/**
 * Stripe `cus_*` ids omitted from the activity JE. AR posting is unchanged.
 * Emergence demo: a sandbox customer that does not exist in Sage, which
 * otherwise 422s the whole week.
 */
export function activityExcludedCustomerIdsFrom(bag: SecretBag): Set<string> {
  const raw = pick(bag, 'ACTIVITY_EXCLUDED_CUSTOMER_IDS', '[]') ?? '[]';
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError('ACTIVITY_EXCLUDED_CUSTOMER_IDS is not valid JSON');
  }
  if (!Array.isArray(parsed) || parsed.some((id) => typeof id !== 'string')) {
    throw new ConfigError('ACTIVITY_EXCLUDED_CUSTOMER_IDS must be a JSON array of customer ids');
  }
  return new Set((parsed as string[]).map((id) => id.trim()).filter((id) => id !== ''));
}

function jsonObjectMap(bag: SecretBag, name: string): Map<string, string> {
  const raw = pick(bag, name, '{}') ?? '{}';
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError(`${name} is not valid JSON`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ConfigError(`${name} must be a JSON object of id → id`);
  }
  return new Map(Object.entries(parsed as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
}

/**
 * The Sage company we post into. Defaults come from the deploy parameters; the
 * fallbacks here are the December reference file's identifiers, which belong to
 * **ERO's** company — see `TenantProfile`. Q3 decides whether
 * `SERVICE_PROVIDER` is emitted at all, so it stays unset unless named.
 */
export function tenantFrom(bag: SecretBag): TenantProfile {
  const field = pick(bag, 'TENANT_SERVICE_PROVIDER_FIELD');
  const contra = pick(bag, 'TENANT_BALANCE_CONTRA_ACCOUNT');
  const bank = pick(bag, 'TENANT_BANK_ACCOUNT');
  return {
    name: pick(bag, 'TENANT_NAME', ERO_AUTOHUB_PROFILE.name) ?? ERO_AUTOHUB_PROFILE.name,
    journal: pick(bag, 'TENANT_JOURNAL', ERO_AUTOHUB_PROFILE.journal) ?? ERO_AUTOHUB_PROFILE.journal,
    arAccount:
      pick(bag, 'TENANT_AR_ACCOUNT', ERO_AUTOHUB_PROFILE.arAccount) ?? ERO_AUTOHUB_PROFILE.arAccount,
    deferredRevenueAccount:
      pick(bag, 'TENANT_DEFERRED_REVENUE_ACCOUNT', ERO_AUTOHUB_PROFILE.deferredRevenueAccount) ??
      ERO_AUTOHUB_PROFILE.deferredRevenueAccount,
    locationId:
      pick(bag, 'TENANT_LOCATION_ID', ERO_AUTOHUB_PROFILE.locationId) ??
      ERO_AUTOHUB_PROFILE.locationId,
    stripeBalanceAccount:
      pick(bag, 'TENANT_STRIPE_BALANCE_ACCOUNT', ERO_AUTOHUB_PROFILE.stripeBalanceAccount) ??
      ERO_AUTOHUB_PROFILE.stripeBalanceAccount,
    feeAccount: pick(bag, 'TENANT_FEE_ACCOUNT', ERO_AUTOHUB_PROFILE.feeAccount) ?? ERO_AUTOHUB_PROFILE.feeAccount,
    ...(field !== undefined ? { serviceProviderField: field } : {}),
    ...(contra !== undefined && contra !== '' ? { balanceContraAccount: contra } : {}),
    ...(bank !== undefined && bank !== '' ? { bankAccount: bank } : {}),
  };
}

export function normalizeConfigFrom(bag: SecretBag): NormalizeConfig {
  const defaultItemCode = pick(bag, 'DEMO_DEFAULT_ITEM_CODE', '') ?? '';
  return {
    itemMap: itemMapFrom(bag),
    amountDerivation: amountDerivationFrom(bag),
    invoiceStatusRule: statusRuleFrom(bag),
    // Q1 is settled: `created`, read in UTC. Not configurable, because the
    // ruling covers AutoHub and a second company would get its own deployment.
    invoiceDateOf: invoiceDateOfUtc,
    ...(defaultItemCode !== '' ? { defaultItemCode } : {}),
  };
}
