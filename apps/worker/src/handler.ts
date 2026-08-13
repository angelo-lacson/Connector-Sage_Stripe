/**
 * Worker Lambda. Two modes, one function — same shape as the reference
 * project's worker, so there is one place to look for anything that touches the
 * ledger.
 *
 * - `invoice` (from SQS): record the invoice against its batch window. Cheap,
 *   idempotent, no accounting.
 * - `batch` (from the schedule, or invoked manually): assemble the window, build
 *   the journal entry and post it.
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
 * leaves the ledger exactly as it found it.
 */

import {
  invoiceDateOfUtc,
  runArBatch,
  windowById,
  windowFor,
  type ArBatchOutcome,
  type StripeInvoice,
} from '@stripe-sage/core';
import {
  DynamoEventStore,
  DynamoPostingLedger,
  isDryRun,
  loadSecrets,
  log,
  pick,
  require_,
  type SecretBag,
} from '@stripe-sage/aws';
import { asJournalPoster, IntacctClient, StaticTokenProvider, tokenProviderFromConfig } from '@stripe-sage/intacct';

import { normalizeConfigFrom, tenantFrom } from './config.js';

interface SqsRecord {
  readonly messageId?: string;
  readonly body?: string;
}
interface LambdaEvent {
  readonly Records?: SqsRecord[];
  readonly mode?: string;
  readonly windowId?: string;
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

async function recordInvoice(bag: SecretBag, message: InvoiceMessage): Promise<void> {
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
}

async function runBatch(bag: SecretBag, windowId: string): Promise<ArBatchOutcome> {
  const dryRun = isDryRun(bag);
  const events = await eventStore(bag).listForWindow(windowId);

  if (events.length === 0) {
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

  const baseUrl = dryRun ? (pick(bag, 'INTACCT_BASE_URL', '') ?? '') : require_(bag, 'INTACCT_BASE_URL');
  const client = new IntacctClient({
    // Neither is read in a dry run: the client returns before it builds a
    // request. Live runs prefer OAuth client-credentials (auto-refresh); a
    // static Bearer is only the fallback when Client ID/secret/username are unset.
    baseUrl,
    tokenProvider: dryRun
      ? new StaticTokenProvider('')
      : tokenProviderFromConfig({
          baseUrl,
          clientId: pick(bag, 'INTACCT_CLIENT_ID'),
          clientSecret: pick(bag, 'INTACCT_CLIENT_SECRET'),
          username: pick(bag, 'INTACCT_USERNAME'),
          staticAccessToken: pick(bag, 'INTACCT_ACCESS_TOKEN'),
        }),
    dryRun,
    payload: {
      serviceProviderField: pick(bag, 'TENANT_SERVICE_PROVIDER_FIELD'),
    },
  });

  const outcome = await runArBatch(
    events.map((e) => e.invoice),
    windowById(windowId),
    {
      normalize: normalizeConfigFrom(bag),
      tenant: tenantFrom(bag),
      ledger: postingLedger(bag),
      poster: asJournalPoster(client),
    },
  );

  log.info('batch_completed', { dryRun, ...outcome });
  return outcome;
}

async function dispatch(bag: SecretBag, payload: LambdaEvent): Promise<unknown> {
  const mode = payload.mode ?? 'invoice';
  if (mode === 'invoice') {
    return recordInvoice(bag, payload as unknown as InvoiceMessage);
  }
  if (mode === 'batch') {
    return runBatch(bag, targetWindowId(payload));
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
  for (const record of event.Records) {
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
  }
  return { batchItemFailures };
}
