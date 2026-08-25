/**
 * Worker Lambda. Three modes, one function — same shape as the reference
 * project's worker, so there is one place to look for anything that touches the
 * ledger.
 *
 * - `invoice` (from SQS): record the invoice, then post its AR journal when
 *   `JE_TIMING=on_finalized`. `on_paid` and `weekly_batch` record only.
 * - `stripe-event` (from SQS): persist a PRD Stripe event. `invoice.paid` on a
 *   Leg B invoice (metadata `sage_invoice_id`) applies cash on Sage AR
 *   (`10000`) and never posts GL-AR. Other `invoice.paid` posts GL-AR only
 *   when `JE_TIMING=on_paid`. Failed charges are flagged.
 *   `reporting.report_run.succeeded` downloads the CSV; activity/balance
 *   posting is queued from Rules, not silent.
 * - `batch` (manual catch-up): assemble a whole window and post remaining AR lines.
 * - `activity` / `balance-control` / `request-reports` / `bank-payout` /
 *   `mercury-ingest`: activity ME JE, Stripe balance identity, live Mercury
 *   deposits, and Mercury-matched bank JE (`Dr 10000 / Cr 10022`). Unmatched
 *   payouts stay pending_match. `mercury-deposit` remains the operator seed.
 * - `sage-to-stripe` (from the Intacct webhook via SQS, or invoked manually):
 *   load a posted Sage AR invoice and create a Stripe invoice to collect payment.
 *
 * **SQS partial-batch failure.** The function returns `batchItemFailures` and the
 * event source is configured with `ReportBatchItemFailures`, so one bad message
 * is retried alone rather than dragging its whole batch back onto the queue.
 * Without that, a single malformed payload would repeatedly re-deliver its
 * healthy neighbours.
 *
 * **Dry run is the default.** `DRY_RUN` must be explicitly `false` to post.
 * `runArBatch` treats a non-posting poster as "release the claims", so a dry run
 * exercises normalisation, window guarding, claiming and building for real, and
 * leaves the ledger exactly as it found it. Leg B does the same against Stripe.
 */

import {
  invoiceDateOfUtc,
  JeBuildError,
  NormalizeError,
  postsArOnInvoiceFinalized,
  postsArOnInvoicePaid,
  postingKey,
  postsArSubledger,
  runVoidReverse,
  sageOriginKey,
  type VoidReverseOutcome,
  replicatedSageInvoiceKey,
  runArSubledgerInvoice,
  matchPayoutsToDeposits,
  runActivityBatch,
  runArBatch,
  runBalanceControl,
  runBankPayoutBatch,
  laterIsoDate,
  runCashApply,
  runSageToStripe,
  windowById,
  windowFor,
  BALANCE_SUMMARY_REPORT_TYPE,
  ITEMIZED_REPORT_TYPE,
  type ActivityBatchOutcome,
  type ArBatchOutcome,
  type ArSubledgerOutcome,
  type BalanceControlOutcome,
  type BankPayoutOutcome,
  type CashApplyOutcome,
  type MercuryDeposit,
  type SageArInvoice,
  type SageToStripeOutcome,
  type StripeInvoice,
} from '@stripe-sage/core';
import {
  DynamoEventStore,
  DynamoPostingLedger,
  isDryRun,
  loadSecrets,
  log,
  OperatorStore,
  pick,
  require_,
  type SecretBag,
} from '@stripe-sage/aws';
import { AR_PAYMENT_PATH, AR_PAYMENT_SUMMARY_PATH, asArSubledgerPoster, asJournalPoster, IntacctClient, IntacctHttpError, StaticTokenProvider, tokenProviderFromConfig, xmlGatewayAuthFromMap } from '@stripe-sage/intacct';
import { StripeHttpError, StripeInvoiceClient, StripeReportingClient } from '@stripe-sage/stripe';
import { MercuryClient, toMercuryDeposit } from '@stripe-sage/mercury';

import {
  clampReportInterval,
  completedReportInterval,
  reportStoreWindow,
  settlementsForWindow,
  summaryForWindow,
  utcInterval,
  windowFromReportInterval,
} from './activity-flow.js';
import {
  loadPayoutsAndDeposits,
  MERCURY_DEPOSIT_WINDOW,
} from './bank-flow.js';
import {
  activityExcludedCustomerIdsFrom,
  applyOperatorSettings,
  arPostingModeFrom,
  voidActionFrom,
  arSubledgerCashAccountFrom,
  arSubledgerDueDaysFrom,
  arSubledgerDiscountAccountFrom,
  arSubledgerRevenueAccountFrom,
  arSubledgerUsesStripeNumberFrom,
  collectionMethodMapFrom,
  customerMapFrom,
  itemMapFrom,
  jeTimingFrom,
  normalizeConfigFrom,
  tenantFrom,
} from './config.js';

interface SqsRecord {
  readonly messageId?: string;
  readonly body?: string;
}
interface LambdaEvent {
  readonly Records?: SqsRecord[];
  readonly mode?: string;
  readonly windowId?: string;
  readonly sageInvoiceKey?: string;
  readonly invoices?: readonly SageArInvoice[];
  readonly top?: number;
  /** Observed Stripe event (not an AR post). */
  readonly eventId?: string;
  readonly eventType?: string;
  readonly objectId?: string;
  readonly object?: Record<string, unknown>;
  readonly depositId?: string;
  readonly amountCents?: number;
  readonly postedDate?: string;
  readonly counterparty?: string;
  /** Mercury ingest window (ISO `YYYY-MM-DD`). Omitted → API default (~30 days). */
  readonly startDate?: string;
  readonly endDate?: string;
  /** Direct-invoke GET of an AR object (cash-apply discovery). Not queued. */
  readonly path?: string;
  /** Direct-invoke POST body for AR payment discovery. Not queued. */
  readonly intacctBody?: unknown;
}

interface InvoiceMessage {
  readonly mode: 'invoice';
  readonly eventId: string;
  readonly invoiceId: string;
  readonly windowId: string;
  readonly invoice: StripeInvoice;
}

function eventStore(bag: SecretBag): DynamoEventStore {
  return new DynamoEventStore({ tableName: require_(bag, 'EVENT_TABLE_NAME') });
}

function postingLedger(bag: SecretBag): DynamoPostingLedger {
  return new DynamoPostingLedger({ tableName: require_(bag, 'LEDGER_TABLE_NAME') });
}

function operatorStore(bag: SecretBag): OperatorStore | undefined {
  const configTable = pick(bag, 'CONFIG_TABLE_NAME');
  if (configTable === undefined || configTable === '') return undefined;
  return new OperatorStore({
    eventTable: require_(bag, 'EVENT_TABLE_NAME'),
    ledgerTable: require_(bag, 'LEDGER_TABLE_NAME'),
    configTable,
  });
}

async function resolvedItemMap(bag: SecretBag): Promise<Map<string, string>> {
  const overlay = await operatorStore(bag)?.getMap('itemMap');
  return overlay !== undefined ? new Map(overlay) : itemMapFrom(bag);
}

async function resolvedCustomerMap(bag: SecretBag): Promise<Map<string, string>> {
  const overlay = await operatorStore(bag)?.getMap('customerMap');
  return overlay !== undefined ? new Map(overlay) : customerMapFrom(bag);
}

/**
 * The window a scheduled run should close. Defaults to the window containing
 * yesterday, so a run early on Monday picks up the week that has just ended
 * rather than the one that has barely begun. An explicit `windowId` overrides
 * it, which is how a missed or re-run batch is handled.
 */
function targetWindowId(event: LambdaEvent): string {
  if (event.windowId !== undefined && event.windowId !== '') return event.windowId;
  const yesterday = Math.floor(Date.now() / 1000) - 24 * 60 * 60;
  return windowFor(invoiceDateOfUtc(yesterday)).id;
}

async function recordInvoice(bag: SecretBag, message: InvoiceMessage): Promise<unknown> {
  const isNew = await eventStore(bag).record({
    eventId: message.eventId,
    invoiceId: message.invoiceId,
    windowId: message.windowId,
    invoice: message.invoice,
  });
  log.info('invoice_recorded', {
    eventId: message.eventId,
    invoiceId: message.invoiceId,
    windowId: message.windowId,
    isNew,
  });
  const skipped = (await operatorStore(bag)?.getSkipped()) ?? [];
  if (skipped.includes(message.invoiceId)) {
    log.info('invoice_skipped', { invoiceId: message.invoiceId, windowId: message.windowId });
    return { skipped: true, invoiceId: message.invoiceId, windowId: message.windowId };
  }
  // Observed Stripe events share this table but must never enter runArBatch.
  if (message.windowId.startsWith('stripe:')) {
    return { recorded: true, posted: false, invoiceId: message.invoiceId, windowId: message.windowId };
  }
  if (!postsArOnInvoiceFinalized(jeTimingFrom(bag))) {
    log.info('invoice_recorded_deferred', {
      invoiceId: message.invoiceId,
      windowId: message.windowId,
      jeTiming: jeTimingFrom(bag),
    });
    return { recorded: true, posted: false, deferred: true, invoiceId: message.invoiceId };
  }
  return postArInvoice(bag, message.windowId, message.invoice);
}

async function recordStripeEvent(
  bag: SecretBag,
  message: {
    readonly eventId: string;
    readonly eventType: string;
    readonly objectId: string;
    readonly object: Record<string, unknown>;
  },
): Promise<unknown> {
  const windowId = `stripe:${message.eventType}`;
  const invoice = {
    ...message.object,
    id: message.objectId,
    stripe_event_type: message.eventType,
  };
  const isNew = await eventStore(bag).record({
    eventId: message.eventId,
    invoiceId: message.objectId,
    windowId,
    // Not an invoice: observed events share this table under a `stripe:` window
    // and never reach runArBatch. The double cast is the honest spelling.
    invoice: invoice as unknown as StripeInvoice,
  });
  log.info('stripe_event_recorded', {
    eventId: message.eventId,
    eventType: message.eventType,
    objectId: message.objectId,
    windowId,
    isNew,
  });

  const relatedInvoiceId = invoiceIdFromStripeObject(message.eventType, message.objectId, message.object);
  const ops = operatorStore(bag);

  // A void or write-off on an invoice we have already replicated. Flagged, not
  // acted on: reversing in Sage is a workflow operation with a closed-period
  // rule nobody has given us, and a write-off needs a bad-debt account that is
  // not named anywhere. Surfacing beats guessing, and beats dropping silently.
  if (message.eventType === 'invoice.voided' || message.eventType === 'invoice.marked_uncollectible') {
    const kind = message.eventType === 'invoice.voided' ? 'voided' : 'uncollectible';
    if (relatedInvoiceId !== undefined) await ops?.setException(relatedInvoiceId, kind);
    const sageInvoiceKey = await replicatedSageInvoiceKey(postingLedger(bag), message.objectId);

    // A void, on a tenant configured to act on one. Uncollectible is
    // deliberately excluded: it is not a void, it needs a bad-debt account
    // nobody has named, and in Stripe it can still become paid.
    if (message.eventType === 'invoice.voided' && voidActionFrom(bag) === 'reverse') {
      const reversal = await reverseVoidedInvoice(bag, message.objectId, sageInvoiceKey);
      log.warn('invoice_voided_reversed', {
        objectId: message.objectId,
        sageInvoiceKey: sageInvoiceKey ?? '(not replicated)',
        outcome: reversal,
      });
      if (reversal.reversed && relatedInvoiceId !== undefined) {
        // The exception existed to make a human look. Nothing is outstanding
        // once the reversal lands, so clear it rather than leaving a queue of
        // resolved items nobody can distinguish from live ones.
        await ops?.clearException(relatedInvoiceId);
      }
      return {
        recorded: true, posted: false, windowId, objectId: message.objectId,
        exception: reversal.reversed ? undefined : kind, sageInvoiceKey, reversal, isNew,
      };
    }

    log.warn('invoice_terminal_state_needs_review', {
      eventType: message.eventType,
      objectId: message.objectId,
      sageInvoiceKey: sageInvoiceKey ?? '(not replicated)',
      note: sageInvoiceKey === undefined
        ? 'never reached Sage — nothing to undo'
        : 'Sage invoice exists and still carries the receivable',
    });
    return {
      recorded: true, posted: false, windowId, objectId: message.objectId,
      exception: kind, sageInvoiceKey, isNew,
    };
  }

  if (message.eventType === 'charge.failed' || message.eventType === 'invoice.payment_failed') {
    if (relatedInvoiceId !== undefined) await ops?.setException(relatedInvoiceId, 'charge_failed');
    log.info('charge_failed_flagged', {
      eventType: message.eventType,
      objectId: message.objectId,
      invoiceId: relatedInvoiceId,
    });
    return { recorded: true, posted: false, windowId, objectId: message.objectId, exception: 'charge_failed' };
  }

  if (message.eventType === 'invoice.paid') {
    if (relatedInvoiceId !== undefined) await ops?.clearException(relatedInvoiceId);
    const sageInvoiceId = sageInvoiceIdFromStripeObject(message.object);
    if (sageInvoiceId !== undefined) {
      const cashApply = await runCashApplyMode(bag, message.objectId, sageInvoiceId, message.object);
      return { recorded: true, posted: false, windowId, objectId: message.objectId, cashApply, isNew };
    }
    const paidInvoice = asStripeInvoice(message.object, message.objectId);

    // Sub-ledger mode settles the invoice rather than posting a second entry:
    // Intacct posts the cash GL itself once the payment is applied (A1).
    //
    // Deliberately ahead of the JE_TIMING guard. Timing says when the
    // *receivable* posts; it must not decide whether cash is applied. Gating
    // this on `on_paid` left an `on_finalized` tenant with an invoice in Sage
    // that could never be settled — the invoice replicates at finalize, the
    // payment arrives, and nothing marks it paid.
    if (paidInvoice !== undefined && postsArSubledger(arPostingModeFrom(bag))) {
      const subledger = await applyCashToSubledgerInvoice(bag, paidInvoice, message.object);
      return { recorded: true, windowId, objectId: message.objectId, subledger, isNew };
    }

    if (!postsArOnInvoicePaid(jeTimingFrom(bag))) {
      return { recorded: true, posted: false, windowId, objectId: message.objectId, isNew };
    }
    if (paidInvoice === undefined) {
      log.warn('invoice_paid_missing_invoice_shape', { objectId: message.objectId });
      return { recorded: true, posted: false, windowId, objectId: message.objectId, isNew };
    }
    const arWindowId = windowFor(invoiceDateOfUtc(paidInvoice.created)).id;
    await eventStore(bag).record({
      eventId: message.eventId,
      invoiceId: paidInvoice.id,
      windowId: arWindowId,
      invoice: paidInvoice,
    });
    const posted = await postArInvoice(bag, arWindowId, paidInvoice);
    return { recorded: true, windowId, objectId: message.objectId, arWindowId, posted };
  }

  if (message.eventType === 'reporting.report_run.succeeded') {
    return attachReportCsv(bag, message, windowId, isNew);
  }

  return { recorded: true, posted: false, windowId, objectId: message.objectId, isNew };
}

/**
 * The one place that chooses between the two receivable paths.
 *
 * `journal` posts GL-AR; `subledger` creates an AR invoice and lets Intacct
 * post the GL from it. Both would book the receivable, so this branch — not a
 * caller — decides, and only one side ever runs for a given invoice.
 */
async function postArInvoice(
  bag: SecretBag,
  windowId: string,
  invoice: StripeInvoice,
): Promise<unknown> {
  // Leg B created this invoice from a Sage one, so the receivable is already
  // in Sage. Replicating it back is how a hand-made Sage invoice became two.
  // Guarded here rather than at the finalize call site because both modes and
  // both call sites route through this function.
  const origin = sageOriginKey(invoice);
  if (origin !== undefined) {
    log.info('ar_post_skipped_sage_origin', {
      invoiceId: invoice.id,
      sageInvoiceKey: origin,
      windowId,
      reason: 'created by Leg B from this Sage invoice — replicating it back would duplicate it',
    });
    return { recorded: true, posted: false, skipped: 'sage-origin', invoiceId: invoice.id, sageInvoiceKey: origin };
  }

  try {
    if (postsArSubledger(arPostingModeFrom(bag))) {
      return await postArSubledgerInvoice(bag, invoice);
    }
    return await runBatch(bag, windowId, [invoice]);
  } catch (error) {
    if (error instanceof NormalizeError && error.code === 'NORM_UNMAPPED_ITEM') {
      await operatorStore(bag)?.setException(invoice.id, 'unmapped_item');
      log.warn('unmapped_item_flagged', { invoiceId: invoice.id, windowId, message: error.message });
      return { recorded: true, posted: false, exception: 'unmapped_item', invoiceId: invoice.id };
    }

    // Every other way the invoice fails to *build* is a data problem, not a
    // transient one — retrying cannot fix an invoice whose totals disagree, so
    // rethrowing only walked it to the DLQ, where nobody looks. Two real cases
    // in AutoHub's June/July: 7 invoices whose discount exceeds the line, and
    // 2 whose subtotal already has the discount applied (one subscription,
    // every month since December). Both vanished silently.
    //
    // Mohit's requirement 10 asks for a reconciliation report that surfaces
    // discrepancies. A discrepancy that fails the message is the one kind the
    // report could never show.
    const buildFailure: NormalizeError | JeBuildError | undefined =
      error instanceof NormalizeError || error instanceof JeBuildError ? error : undefined;
    if (buildFailure !== undefined) {
      await operatorStore(bag)?.setException(invoice.id, 'cannot_post');
      log.warn('invoice_cannot_post', {
        invoiceId: invoice.id,
        windowId,
        code: buildFailure.code,
        message: buildFailure.message,
      });
      return {
        recorded: true, posted: false, exception: 'cannot_post',
        invoiceId: invoice.id, code: buildFailure.code, reason: buildFailure.message,
      };
    }
    throw error;
  }
}

/**
 * Reverse a replicated invoice after a Stripe void, payment first.
 *
 * The payment key is read from the same ledger that recorded the cash apply, so
 * a paid-then-voided invoice unwinds in the order Sage requires without asking
 * Sage what it knows.
 */
async function reverseVoidedInvoice(
  bag: SecretBag,
  stripeInvoiceId: string,
  sageInvoiceKey: string | undefined,
): Promise<VoidReverseOutcome> {
  const ledger = postingLedger(bag);
  const paymentRecord = await ledger.get(postingKey('SAGE-CASH', stripeInvoiceId, 'apply'));
  const client = intacctClient(bag, isDryRun(bag));

  return runVoidReverse(stripeInvoiceId, {
    ledger,
    poster: {
      reverse: async (what, input) => client.reverse(what, input),
    },
    sageInvoiceKey,
    ...(paymentRecord?.state === 'posted' && paymentRecord.intacctRef !== undefined
      ? { sagePaymentKey: paymentRecord.intacctRef }
      : {}),
    // The date the void happened, not the invoice date — a June invoice voided
    // in August belongs in August, not in a period finance has closed.
    dateReversed: invoiceDateOfUtc(Math.floor(Date.now() / 1000)),
  });
}

/** Stripe invoice → AR invoice in the Intacct sub-ledger (`subledger` mode). */
async function postArSubledgerInvoice(
  bag: SecretBag,
  invoice: StripeInvoice,
): Promise<ArSubledgerOutcome> {
  const dryRun = isDryRun(bag);
  // An aging report is a list of receivables that are *still open*. Replicating
  // only at payment produces invoices that are created and settled in the same
  // breath, so the aging is permanently empty — the one thing the sub-ledger
  // was asked for. Sub-ledger tenants want `on_finalized`.
  const timing = jeTimingFrom(bag);
  if (!postsArOnInvoiceFinalized(timing)) {
    log.warn('ar_subledger_timing_defeats_aging', {
      jeTiming: timing,
      invoiceId: invoice.id,
      hint: 'set JE_TIMING=on_finalized so invoices age in Sage before they are paid',
    });
  }
  const outcome = await runArSubledgerInvoice(invoice, {
    normalize: { ...normalizeConfigFrom(bag), itemMap: await resolvedItemMap(bag) },
    tenant: tenantFrom(bag),
    ledger: postingLedger(bag),
    poster: asArSubledgerPoster(intacctClient(bag, dryRun)),
    dueDays: arSubledgerDueDaysFrom(bag),
    revenueAccount: arSubledgerRevenueAccountFrom(bag),
    discountAccount: arSubledgerDiscountAccountFrom(bag),
    useStripeInvoiceNumber: arSubledgerUsesStripeNumberFrom(bag),
  });
  log.info('ar_subledger_completed', { dryRun, ...outcome });
  return outcome;
}

/**
 * `invoice.paid` in `subledger` mode: make sure the invoice exists in Sage,
 * then settle it. Replication runs first because `JE_TIMING=on_paid` means this
 * event is the first time we have seen the invoice at all; under
 * `on_finalized` it is already posted and returns `already-posted` untouched.
 *
 * The Sage key comes from the ledger rather than a second lookup — the same
 * record that stops a duplicate invoice is the one that names what to pay.
 */
async function applyCashToSubledgerInvoice(
  bag: SecretBag,
  paidInvoice: StripeInvoice,
  object: Record<string, unknown>,
): Promise<unknown> {
  const replication = await postArSubledgerInvoice(bag, paidInvoice);
  const sageInvoiceKey = await replicatedSageInvoiceKey(postingLedger(bag), paidInvoice.id);
  if (sageInvoiceKey === undefined) {
    log.warn('ar_subledger_not_replicated', {
      invoiceId: paidInvoice.id,
      reason: replication.reason,
    });
    return { replication, cashApply: { posted: false, reason: 'no-sage-invoice' } };
  }
  // Stripe-origin: the money is in Stripe's wallet, not the bank. The bank leg
  // happens later, when Stripe pays out.
  const cashApply = await runCashApplyMode(
    bag,
    paidInvoice.id,
    sageInvoiceKey,
    object,
    arSubledgerCashAccountFrom(bag),
  );
  return { replication, cashApply };
}

function invoiceIdFromStripeObject(
  eventType: string,
  objectId: string,
  object: Record<string, unknown>,
): string | undefined {
  // On these the event object *is* the invoice, so the id is the object id.
  // Everything else (charges, payouts) carries the invoice as a nested ref.
  // Omitting the terminal states here meant a void was recorded but never
  // flagged, because the lookup fell through to a `object.invoice` that an
  // invoice object does not have.
  if (
    eventType === 'invoice.paid' ||
    eventType === 'invoice.payment_failed' ||
    eventType === 'invoice.voided' ||
    eventType === 'invoice.marked_uncollectible'
  ) {
    return objectId.startsWith('in_') ? objectId : undefined;
  }
  const raw = object['invoice'];
  if (typeof raw === 'string' && raw.startsWith('in_')) return raw;
  if (typeof raw === 'object' && raw !== null) {
    const id = (raw as Record<string, unknown>)['id'];
    if (typeof id === 'string' && id.startsWith('in_')) return id;
  }
  return undefined;
}

function asStripeInvoice(object: Record<string, unknown>, fallbackId: string): StripeInvoice | undefined {
  const id = typeof object['id'] === 'string' && object['id'] !== '' ? object['id'] : fallbackId;
  if (!id.startsWith('in_')) return undefined;
  if (typeof object['customer'] !== 'string' || object['customer'] === '') return undefined;
  if (typeof object['created'] !== 'number') return undefined;
  const lines = object['lines'];
  if (typeof lines !== 'object' || lines === null) return undefined;
  return { ...object, id } as StripeInvoice;
}

function sageInvoiceIdFromStripeObject(object: Record<string, unknown>): string | undefined {
  const meta = object['metadata'];
  if (typeof meta !== 'object' || meta === null) return undefined;
  const id = (meta as Record<string, unknown>)['sage_invoice_id'];
  return typeof id === 'string' && id.trim() !== '' ? id.trim() : undefined;
}

function cashApplyCustomerId(object: Record<string, unknown>): string {
  const meta = object['metadata'];
  if (typeof meta === 'object' && meta !== null) {
    const intacct = (meta as Record<string, unknown>)['intacct_customer_id'];
    if (typeof intacct === 'string' && intacct.trim() !== '') return intacct.trim();
  }
  const customer = object['customer'];
  return typeof customer === 'string' ? customer : '';
}

function amountPaidCents(object: Record<string, unknown>): number {
  const paid = object['amount_paid'];
  return typeof paid === 'number' && Number.isInteger(paid) && paid > 0 ? paid : 0;
}

function paidOnDate(object: Record<string, unknown>): string {
  const transitions = object['status_transitions'];
  if (typeof transitions === 'object' && transitions !== null) {
    const paidAt = (transitions as Record<string, unknown>)['paid_at'];
    if (typeof paidAt === 'number') return invoiceDateOfUtc(paidAt);
  }
  const created = object['created'];
  if (typeof created === 'number') return invoiceDateOfUtc(created);
  return invoiceDateOfUtc(Math.floor(Date.now() / 1000));
}

async function runCashApplyMode(
  bag: SecretBag,
  stripeInvoiceId: string,
  sageInvoiceId: string,
  object: Record<string, unknown>,
  /** Defaults to the tenant bank account — correct for Leg B, not for Leg A. */
  cashGlAccount?: string,
): Promise<CashApplyOutcome> {
  const dryRun = isDryRun(bag);
  const client = intacctClient(bag, dryRun);
  const paymentMethod =
    (pick(bag, 'TENANT_AR_PAYMENT_METHOD', 'creditCard') ?? 'creditCard').trim() || 'creditCard';
  let receivedDate = paidOnDate(object);
  if (!dryRun) {
    try {
      const sage = await client.getArInvoice(sageInvoiceId);
      receivedDate = laterIsoDate(receivedDate, sage.invoiceDate);
    } catch (error) {
      log.warn('cash_apply_sage_date_unreadable', {
        sageInvoiceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const outcome = await runCashApply(
    {
      stripeInvoiceId,
      sageInvoiceId,
      customerId: cashApplyCustomerId(object),
      amountCents: amountPaidCents(object),
      receivedDate,
      cashGlAccount: (cashGlAccount ?? tenantFrom(bag).bankAccount)?.trim() ?? '',
      paymentMethod,
    },
    {
      ledger: postingLedger(bag),
      poster: {
        async apply(request) {
          const result = await client.createArPayment({
            sageInvoiceKey: request.sageInvoiceId,
            customerId: request.customerId,
            amountCents: request.amountCents,
            receivedDate: request.receivedDate,
            cashGlAccount: request.cashGlAccount,
            paymentMethod: request.paymentMethod,
            documentNumber: request.stripeInvoiceId,
            description: `Stripe ${request.stripeInvoiceId}`,
          });
          return result.posted
            ? { posted: true, ...(result.intacctRef !== undefined ? { intacctRef: result.intacctRef } : {}) }
            : { posted: false, payload: result.payload };
        },
      },
    },
  );
  log.info('cash_apply_completed', { dryRun, ...outcome });
  return outcome;
}

async function intacctGet(bag: SecretBag, path: string): Promise<unknown> {
  const allowed =
    path.startsWith('/objects/accounts-receivable/') ||
    path.startsWith('/objects/cash-management/') ||
    path.startsWith('/objects/general-ledger/');
  if (!allowed) {
    throw new Error('intacct-get is restricted to AR, cash-management, and GL account objects');
  }
  return intacctClient(bag, false).getJson(path);
}

async function intacctPost(bag: SecretBag, path: string | undefined, body: unknown): Promise<unknown> {
  const allowed = new Set([
    AR_PAYMENT_PATH,
    AR_PAYMENT_SUMMARY_PATH,
    '/objects/accounts-receivable/payment-detail',
    '/services/core/query',
  ]);
  if (path === undefined || !allowed.has(path)) {
    throw new Error('intacct-post is restricted to AR payment objects and core query');
  }
  if (typeof body !== 'object' || body === null) {
    throw new Error('intacct-post requires intacctBody');
  }
  return intacctClient(bag, false).postJson(path, body);
}

async function runBatch(
  bag: SecretBag,
  windowId: string,
  invoices?: readonly StripeInvoice[],
): Promise<ArBatchOutcome> {
  // The dashboard's "Close window" reaches `runArBatch` without passing through
  // `postArInvoice`, so the posting-mode branch there is not enough on its own:
  // one operator click in sub-ledger mode would post GL-AR journals on top of
  // AR invoices that already carry the same receivable. Refuse here, at the
  // funnel both callers share, rather than trusting nobody presses the button.
  if (postsArSubledger(arPostingModeFrom(bag))) {
    throw new Error(
      `AR_POSTING_MODE=subledger: refusing to post a GL-AR journal for ${windowId}. ` +
        'The receivable is already on the AR invoice — posting the journal too would book it twice. ' +
        'Replay the individual invoices instead, or switch AR_POSTING_MODE to journal.',
    );
  }

  const dryRun = isDryRun(bag);
  const toProcess =
    invoices ?? (await eventStore(bag).listForWindow(windowId)).map((e) => e.invoice);

  if (toProcess.length === 0) {
    log.warn('batch_empty', { windowId });
    return {
      windowId,
      posted: false,
      journalLineCount: 0,
      claimedLines: 0,
      alreadyPostedLines: 0,
      alreadyPendingLines: 0,
    };
  }

  const outcome = await runArBatch(
    toProcess,
    windowById(windowId),
    {
      normalize: { ...normalizeConfigFrom(bag), itemMap: await resolvedItemMap(bag) },
      tenant: tenantFrom(bag),
      ledger: postingLedger(bag),
      poster: asJournalPoster(intacctClient(bag, dryRun)),
    },
  );

  log.info('batch_completed', { dryRun, ...outcome });
  return outcome;
}

async function runActivityMode(bag: SecretBag, windowId: string): Promise<ActivityBatchOutcome> {
  const window = windowById(windowId);
  const dryRun = isDryRun(bag);
  const { settlements, source } = await settlementsForWindow(
    eventStore(bag),
    window,
    reportingClient(bag),
    activityExcludedCustomerIdsFrom(bag),
  );
  if (settlements.length === 0) {
    log.warn('activity_empty', { windowId, source });
    return {
      windowId,
      source,
      posted: false,
      journalLineCount: 0,
      claimedSettlements: 0,
      alreadyPostedSettlements: 0,
      alreadyPendingSettlements: 0,
      skippedMixedSettlements: 0,
    };
  }
  log.info('activity_posting', {
    windowId,
    source,
    dryRun,
    settlementCount: settlements.length,
    customers: [...new Set(settlements.map((row) => row.customerId || '(none)'))],
    balanceTransactionIds: settlements.map((row) => row.balanceTransactionId),
  });
  const outcome = await runActivityBatch(settlements, window, source, {
    tenant: tenantFrom(bag),
    ledger: postingLedger(bag),
    poster: asJournalPoster(intacctClient(bag, dryRun)),
  });
  log.info('activity_completed', { dryRun, ...outcome });
  return outcome;
}

async function runBalanceControlMode(bag: SecretBag, windowId: string): Promise<BalanceControlOutcome | { posted: false; reason: 'no-summary-report'; windowId: string }> {
  const window = windowById(windowId);
  const summary = await summaryForWindow(eventStore(bag), window);
  if (summary === undefined) {
    log.warn('balance_control_no_summary', { windowId });
    return { posted: false, reason: 'no-summary-report', windowId };
  }
  const dryRun = isDryRun(bag);
  const thresholdRaw = pick(bag, 'BALANCE_CONTROL_THRESHOLD_CENTS', '1') ?? '1';
  const thresholdCents = Number(thresholdRaw);
  const outcome = await runBalanceControl(summary, window, {
    tenant: tenantFrom(bag),
    ledger: postingLedger(bag),
    poster: asJournalPoster(intacctClient(bag, dryRun)),
    ...(Number.isFinite(thresholdCents) ? { thresholdCents } : {}),
  });
  await eventStore(bag).record({
    eventId: `balance-control:${windowId}`,
    invoiceId: 'result',
    windowId: `balance-control:${windowId}`,
    invoice: {
      id: 'result',
      customer: '',
      created: 0,
      currency: 'usd',
      lines: { data: [] },
      stripe_event_type: 'balance-control',
      ...outcome,
    } as unknown as StripeInvoice,
  });
  log.info('balance_control_completed', { dryRun, ...outcome });
  return outcome;
}

async function runBankPayoutMode(bag: SecretBag, windowId: string): Promise<BankPayoutOutcome> {
  const window = windowById(windowId);
  const dryRun = isDryRun(bag);
  const { payouts, deposits } = await loadPayoutsAndDeposits(eventStore(bag), window);
  const needle = (pick(bag, 'MERCURY_COUNTERPARTY_PATTERN', 'STRIPE') ?? 'STRIPE').trim();
  const match = matchPayoutsToDeposits(payouts, deposits, { counterpartyNeedle: needle });
  await eventStore(bag).record({
    eventId: `payout-match:${windowId}`,
    invoiceId: 'result',
    windowId: `payout-match:${windowId}`,
    invoice: {
      id: 'result',
      customer: '',
      created: 0,
      currency: 'usd',
      lines: { data: [] },
      stripe_event_type: 'payout-match',
      matched: match.matched.map((row) => ({
        payoutId: row.payout.payoutId,
        depositId: row.deposit.depositId,
        amountCents: row.payout.amountCents,
      })),
      pendingMatch: match.pendingMatch.map((row) => row.payoutId),
    } as unknown as StripeInvoice,
  });
  const outcome = await runBankPayoutBatch(match.matched, match.pendingMatch.length, window, {
    tenant: tenantFrom(bag),
    ledger: postingLedger(bag),
    poster: asJournalPoster(intacctClient(bag, dryRun)),
  });
  log.info('bank_payout_completed', { dryRun, ...outcome });
  return outcome;
}

async function recordMercuryDeposit(bag: SecretBag, event: LambdaEvent): Promise<unknown> {
  const depositId = event.depositId?.trim() ?? '';
  const amountCents = event.amountCents;
  const postedDate = event.postedDate?.trim() ?? '';
  const counterparty = event.counterparty?.trim() ?? 'STRIPE';
  if (depositId === '' || postedDate === '' || typeof amountCents !== 'number' || amountCents <= 0) {
    throw new Error('mercury-deposit requires depositId, amountCents, and postedDate');
  }
  await storeMercuryDeposit(bag, { depositId, amountCents, postedDate, counterparty });
  return { recorded: true, depositId, amountCents, postedDate, counterparty };
}

async function storeMercuryDeposit(bag: SecretBag, deposit: MercuryDeposit): Promise<void> {
  await eventStore(bag).record({
    eventId: `mercury:${deposit.depositId}`,
    invoiceId: deposit.depositId,
    windowId: MERCURY_DEPOSIT_WINDOW,
    invoice: {
      id: deposit.depositId,
      customer: '',
      created: 0,
      currency: 'usd',
      lines: { data: [] },
      stripe_event_type: 'mercury.deposit',
      amountCents: deposit.amountCents,
      postedDate: deposit.postedDate,
      counterparty: deposit.counterparty,
    } as unknown as StripeInvoice,
  });
  log.info('mercury_deposit_recorded', {
    depositId: deposit.depositId,
    amountCents: deposit.amountCents,
    postedDate: deposit.postedDate,
    counterparty: deposit.counterparty,
  });
}

async function ingestMercuryDeposits(bag: SecretBag, event: LambdaEvent): Promise<unknown> {
  const token = require_(bag, 'MERCURY_API_TOKEN');
  const accountId = require_(bag, 'MERCURY_ACCOUNT_ID');
  const baseUrl =
    (pick(bag, 'MERCURY_API_BASE_URL', 'https://api-sandbox.mercury.com/api/v1') ??
      'https://api-sandbox.mercury.com/api/v1').replace(/\/$/, '');
  const client = new MercuryClient({ baseUrl, token });
  const startDate = event.startDate?.trim() || undefined;
  const endDate = event.endDate?.trim() || undefined;
  const rows = await client.listTransactions({
    accountId,
    ...(startDate !== undefined ? { start: startDate } : {}),
    ...(endDate !== undefined ? { end: endDate } : {}),
  });
  const deposits = rows.map(toMercuryDeposit).filter((row): row is MercuryDeposit => row !== undefined);
  for (const deposit of deposits) await storeMercuryDeposit(bag, deposit);
  log.info('mercury_ingest_completed', {
    accountId,
    fetched: rows.length,
    credits: deposits.length,
    startDate,
    endDate,
  });
  return {
    recorded: true,
    accountId,
    fetched: rows.length,
    credits: deposits.length,
    deposits: deposits.map((row) => ({
      depositId: row.depositId,
      amountCents: row.amountCents,
      postedDate: row.postedDate,
      counterparty: row.counterparty,
    })),
  };
}

async function requestReports(bag: SecretBag, windowId: string): Promise<unknown> {
  const client = reportingClient(bag);
  if (client === undefined) {
    throw new Error('STRIPE_SECRET_KEY is required to request Stripe reports');
  }
  const window = windowById(windowId);
  const full = utcInterval(window);
  const interval = completedReportInterval(full);
  if (interval === undefined) {
    log.warn('reports_window_not_complete', { windowId, full });
    return { requested: false, reason: 'window-not-complete', windowId, interval: full };
  }
  const [itemized, summary] = await Promise.all([
    createReportRunClamped(client, {
      reportType: ITEMIZED_REPORT_TYPE,
      intervalStart: interval.start,
      intervalEnd: interval.end,
    }),
    createReportRunClamped(client, {
      reportType: BALANCE_SUMMARY_REPORT_TYPE,
      intervalStart: interval.start,
      intervalEnd: interval.end,
    }),
  ]);
  log.info('reports_requested', {
    windowId,
    itemized: itemized.id,
    summary: summary.id,
    interval,
  });
  return {
    requested: true,
    windowId,
    interval,
    itemized: { id: itemized.id, status: itemized.status },
    summary: { id: summary.id, status: summary.status },
  };
}

async function createReportRunClamped(
  client: StripeReportingClient,
  args: { readonly reportType: string; readonly intervalStart: number; readonly intervalEnd: number },
) {
  try {
    return await client.createReportRun(args);
  } catch (error) {
    if (!(error instanceof StripeHttpError) || error.status !== 400) throw error;
    const clamped = clampReportInterval(
      { start: args.intervalStart, end: args.intervalEnd },
      error.body,
    );
    if (clamped === undefined) throw error;
    log.warn('report_interval_clamped', {
      reportType: args.reportType,
      requestedStart: args.intervalStart,
      clampedStart: clamped.start,
      intervalEnd: args.intervalEnd,
    });
    return client.createReportRun({
      reportType: args.reportType,
      intervalStart: clamped.start,
      intervalEnd: clamped.end,
    });
  }
}

async function attachReportCsv(
  bag: SecretBag,
  message: {
    readonly eventId: string;
    readonly eventType: string;
    readonly objectId: string;
    readonly object: Record<string, unknown>;
  },
  stripeWindowId: string,
  isNew: boolean,
): Promise<unknown> {
  const reportType = typeof message.object['report_type'] === 'string' ? message.object['report_type'] : '';
  const parameters = message.object['parameters'];
  const intervalStart =
    typeof parameters === 'object' && parameters !== null && typeof (parameters as { interval_start?: unknown }).interval_start === 'number'
      ? (parameters as { interval_start: number }).interval_start
      : undefined;
  const result = message.object['result'];
  const url =
    typeof result === 'object' && result !== null && typeof (result as { url?: unknown }).url === 'string'
      ? (result as { url: string }).url
      : '';

  let csv = '';
  const client = reportingClient(bag);
  if (url !== '' && client !== undefined) {
    csv = await client.downloadResult(url);
  }

  let reportWindowId: string | undefined;
  if (intervalStart !== undefined && reportType !== '') {
    const window = windowFromReportInterval(intervalStart);
    reportWindowId = window.id;
    await eventStore(bag).record({
      eventId: message.eventId,
      invoiceId: reportType,
      windowId: reportStoreWindow(window.id),
      invoice: {
        id: message.objectId,
        customer: '',
        created: intervalStart,
        currency: 'usd',
        lines: { data: [] },
        stripe_event_type: 'reporting.report_run.succeeded',
        report_type: reportType,
        csv,
      } as unknown as StripeInvoice,
    });
  }

  log.info('report_csv_stored', {
    objectId: message.objectId,
    reportType,
    reportWindowId,
    csvBytes: csv.length,
  });
  return {
    recorded: true,
    posted: false,
    windowId: stripeWindowId,
    objectId: message.objectId,
    reportType,
    reportWindowId,
    csvStored: csv.length > 0,
    isNew,
  };
}

function reportingClient(bag: SecretBag): StripeReportingClient | undefined {
  const key = pick(bag, 'STRIPE_SECRET_KEY');
  if (key === undefined || key === '') return undefined;
  return new StripeReportingClient({ secretKey: key });
}

/** Reused across warm invocations so Intacct OAuth is not re-fetched every Sage invoice. */
let liveIntacct: { readonly fingerprint: string; readonly client: IntacctClient } | undefined;

function intacctClient(bag: SecretBag, dryRun: boolean): IntacctClient {
  // Neither token is read in a dry-run write: the client returns before it
  // builds a request. Live runs prefer OAuth client-credentials (auto-refresh);
  // a static Bearer is only the fallback when Client ID/secret/username are unset.
  const baseUrl = dryRun ? (pick(bag, 'INTACCT_BASE_URL', '') ?? '') : require_(bag, 'INTACCT_BASE_URL');
  if (dryRun) {
    return new IntacctClient({
      baseUrl,
      tokenProvider: new StaticTokenProvider(''),
      dryRun,
      payload: {
        serviceProviderField: pick(bag, 'TENANT_SERVICE_PROVIDER_FIELD'),
      },
    });
  }

  const fingerprint = [
    baseUrl,
    pick(bag, 'INTACCT_CLIENT_ID', '') ?? '',
    pick(bag, 'INTACCT_USERNAME', '') ?? '',
    pick(bag, 'INTACCT_ACCESS_TOKEN', '') ?? '',
    pick(bag, 'INTACCT_SENDER_ID', '') ?? '',
    pick(bag, 'INTACCT_SENDER_PASSWORD', '') ?? '',
    pick(bag, 'INTACCT_USER_PASSWORD', '') ?? '',
    pick(bag, 'INTACCT_COMPANY_ID', '') ?? '',
  ].join('\0');
  if (liveIntacct?.fingerprint === fingerprint) return liveIntacct.client;

  const tokenProvider = tokenProviderFromConfig({
    baseUrl,
    clientId: pick(bag, 'INTACCT_CLIENT_ID'),
    clientSecret: pick(bag, 'INTACCT_CLIENT_SECRET'),
    username: pick(bag, 'INTACCT_USERNAME'),
    staticAccessToken: pick(bag, 'INTACCT_ACCESS_TOKEN'),
  });
  // Overlap the token round-trip with Dynamo mapping / other work on this tick.
  void tokenProvider.accessToken().catch(() => undefined);

  const xml = xmlGatewayAuthFromMap(bag, baseUrl);
  const client = new IntacctClient({
    baseUrl,
    tokenProvider,
    dryRun,
    payload: {
      serviceProviderField: pick(bag, 'TENANT_SERVICE_PROVIDER_FIELD'),
    },
    ...(xml !== undefined ? { xml } : {}),
  });
  liveIntacct = { fingerprint, client };
  return client;
}

/**
 * Leg B. Dry-run still reads Sage (a GET is not a financial write) unless the
 * caller already supplied `invoices`. Stripe writes are suppressed until
 * `DRY_RUN=false` and `STRIPE_SECRET_KEY` is set.
 */
async function runSageToStripeMode(bag: SecretBag, event: LambdaEvent): Promise<SageToStripeOutcome> {
  const dryRun = isDryRun(bag);
  const daysRaw = pick(bag, 'SAGE_TO_STRIPE_DAYS_UNTIL_DUE', '30') ?? '30';
  const daysUntilDue = Number(daysRaw);
  const send = (pick(bag, 'SAGE_TO_STRIPE_SEND', 'false') ?? 'false').trim().toLowerCase() === 'true';

  const [invoices, customerMap] = await Promise.all([
    loadSageInvoices(bag, event),
    resolvedCustomerMap(bag),
  ]);
  const stripeField = (pick(bag, 'INTACCT_STRIPE_INVOICE_FIELD', 'referenceNumber') ?? 'referenceNumber').trim()
    || 'referenceNumber';
  const intacct = intacctClient(bag, dryRun);

  const outcome = await runSageToStripe(invoices, {
    normalize: {
      customerMap,
      locationId: tenantFrom(bag).locationId,
      collectionMethods: collectionMethodMapFrom(bag),
    },
    ledger: postingLedger(bag),
    poster: new StripeInvoiceClient({
      secretKey: dryRun ? (pick(bag, 'STRIPE_SECRET_KEY', '') ?? '') : require_(bag, 'STRIPE_SECRET_KEY'),
      dryRun,
      daysUntilDue: Number.isFinite(daysUntilDue) && daysUntilDue > 0 ? daysUntilDue : 30,
      send,
    }),
    writeBack: {
      recordStripeInvoiceId(sageInvoiceId, stripeInvoiceId) {
        return intacct.patchArInvoice(sageInvoiceId, { [stripeField]: stripeInvoiceId });
      },
    },
  });

  log.info('sage_to_stripe_completed', { dryRun, ...outcome, results: outcome.results });
  return outcome;
}

async function loadSageInvoices(
  bag: SecretBag,
  event: LambdaEvent,
): Promise<readonly SageArInvoice[]> {
  if (event.invoices !== undefined) return event.invoices;

  const client = intacctClient(bag, false);
  if (event.sageInvoiceKey !== undefined && event.sageInvoiceKey !== '') {
    return [await client.getArInvoice(event.sageInvoiceKey)];
  }
  return client.listArInvoices({ top: event.top ?? 50 });
}

async function dispatch(bag: SecretBag, payload: LambdaEvent): Promise<unknown> {
  const mode = payload.mode ?? 'invoice';
  if (mode === 'invoice') {
    return recordInvoice(bag, payload as unknown as InvoiceMessage);
  }
  if (mode === 'stripe-event') {
    const eventId = payload.eventId ?? '';
    const eventType = payload.eventType ?? '';
    const objectId = payload.objectId ?? '';
    const object = payload.object ?? {};
    if (eventId === '' || eventType === '' || objectId === '') {
      throw new Error('stripe-event requires eventId, eventType, and objectId');
    }
    return recordStripeEvent(bag, { eventId, eventType, objectId, object });
  }
  if (mode === 'batch') {
    return runBatch(bag, targetWindowId(payload));
  }
  if (mode === 'activity') {
    return runActivityMode(bag, targetWindowId(payload));
  }
  if (mode === 'balance-control') {
    return runBalanceControlMode(bag, targetWindowId(payload));
  }
  if (mode === 'request-reports') {
    return requestReports(bag, targetWindowId(payload));
  }
  if (mode === 'bank-payout') {
    return runBankPayoutMode(bag, targetWindowId(payload));
  }
  if (mode === 'mercury-deposit') {
    return recordMercuryDeposit(bag, payload);
  }
  if (mode === 'mercury-ingest') {
    return ingestMercuryDeposits(bag, payload);
  }
  if (mode === 'sage-to-stripe') {
    return runSageToStripeMode(bag, payload);
  }
  if (mode === 'intacct-get') {
    return intacctGet(bag, payload.path ?? '/objects/accounts-receivable/payment?$top=1');
  }
  if (mode === 'intacct-post') {
    return intacctPost(bag, payload.path, payload.intacctBody);
  }
  throw new Error(`Unsupported mode: ${mode}`);
}

export async function handler(event: LambdaEvent): Promise<unknown> {
  const bag = await loadSecrets();

  // Operator overrides before any config is read. Reapplied every invocation so
  // a warm container picks up a change — and so removing one reverts to what
  // was deployed rather than sticking at the old value.
  const applied = applyOperatorSettings(await operatorStore(bag)?.getSettings());
  if (Object.keys(applied).length > 0) {
    log.info('operator_settings_applied', applied);
  }

  if (!Array.isArray(event.Records)) {
    const result = await dispatch(bag, event);
    log.info('direct_invocation_completed', { mode: event.mode ?? 'invoice' });
    return result;
  }

  const batchItemFailures: { itemIdentifier: string }[] = [];
  await Promise.all(
    event.Records.map(async (record) => {
      const messageId = record.messageId ?? '';
      try {
        const payload = JSON.parse(record.body ?? '{}') as LambdaEvent;
        await dispatch(bag, payload);
      } catch (error) {
        log.error('sqs_message_failed', {
          messageId,
          error: error instanceof Error ? error.message : String(error),
          ...(error instanceof IntacctHttpError ? { intacctStatus: error.status, intacctBody: error.body } : {}),
        });
        if (messageId !== '') batchItemFailures.push({ itemIdentifier: messageId });
      }
    }),
  );
  return { batchItemFailures };
}
