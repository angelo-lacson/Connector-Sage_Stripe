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
  postEveryStatus,
  postPaidAndOpenOnly,
  type AmountDerivation,
  type InvoiceStatusRule,
  type NormalizeConfig,
  type TenantProfile,
} from '@stripe-sage/core';
import { ConfigError, pick, require_, type SecretBag } from '@stripe-sage/aws';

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
    ...(field !== undefined ? { serviceProviderField: field } : {}),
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
