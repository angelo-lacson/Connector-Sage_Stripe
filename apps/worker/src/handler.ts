/**
 * Worker Lambda. Three modes, one function — same shape as the reference
 * project's worker, so there is one place to look for anything that touches the
 * ledger.
 *
 * - `invoice` (from SQS): record the invoice, then post its AR journal to Sage
 *   immediately (demo: no weekly wait). Ledger still skips already-posted lines.
 * - `batch` (manual catch-up): assemble a whole window and post remaining lines.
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
  runArBatch,
  runSageToStripe,
  windowById,
  windowFor,
  type ArBatchOutcome,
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
import { asJournalPoster, IntacctClient, StaticTokenProvider, tokenProviderFromConfig } from '@stripe-sage/intacct';
import { StripeInvoiceClient } from '@stripe-sage/stripe';

import { customerMapFrom, itemMapFrom, normalizeConfigFrom, tenantFrom } from './config.js';

interface SqsRecord {
  readonly messageId?: string;
  readonly body?: string;
}
interface LambdaEvent {
  readonly Records?: SqsRecord[];
  readonly mode?: string;
  readonly windowId?: string;
  /** Leg B: fetch this Intacct AR invoice key. */
  readonly sageInvoiceKey?: string;
  /** Leg B: skip the Intacct poll and process these invoices (tests / demo). */
  readonly invoices?: readonly SageArInvoice[];
  /** Leg B: how many recent AR invoices to list when polling. */
  readonly top?: number;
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
  // Post this invoice now. Do not assemble the rest of the window — leftover
  // Dashboard test events in the same week would otherwise fail the whole JE.
  // A redelivery is safe: the ledger no-ops already-posted lines.
  return runBatch(bag, message.windowId, [message.invoice]);
}

async function runBatch(
  bag: SecretBag,
  windowId: string,
  invoices?: readonly StripeInvoice[],
): Promise<ArBatchOutcome> {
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

  const client = new IntacctClient({
    baseUrl,
    tokenProvider,
    dryRun,
    payload: {
      serviceProviderField: pick(bag, 'TENANT_SERVICE_PROVIDER_FIELD'),
    },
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

  const outcome = await runSageToStripe(invoices, {
    normalize: {
      customerMap,
      locationId: tenantFrom(bag).locationId,
    },
    ledger: postingLedger(bag),
    poster: new StripeInvoiceClient({
      secretKey: dryRun ? (pick(bag, 'STRIPE_SECRET_KEY', '') ?? '') : require_(bag, 'STRIPE_SECRET_KEY'),
      dryRun,
      daysUntilDue: Number.isFinite(daysUntilDue) && daysUntilDue > 0 ? daysUntilDue : 30,
      send,
    }),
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
  if (mode === 'batch') {
    return runBatch(bag, targetWindowId(payload));
  }
  if (mode === 'sage-to-stripe') {
    return runSageToStripeMode(bag, payload);
  }
  throw new Error(`Unsupported mode: ${mode}`);
}

export async function handler(event: LambdaEvent): Promise<unknown> {
  const bag = await loadSecrets();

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
        });
        if (messageId !== '') batchItemFailures.push({ itemIdentifier: messageId });
      }
    }),
  );
  return { batchItemFailures };
}
