/**
 * Operator dashboard Lambda.
 *
 * Serves the React SPA under `/dashboard` and a JSON API under `/admin/*`.
 * Auth is a shared dashboard token (Secrets Manager `DASHBOARD_TOKEN`) compared
 * constant-time. Clerk is the PRD end-state; a token is enough to operate this
 * stack today without a second identity product.
 *
 * Mutations that touch Sage or Stripe go through the existing SQS worker —
 * the dashboard never posts a journal itself.
 */

import { timingSafeEqual } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import {
  BatchWindowError,
  DEFAULT_DATE_SLACK_DAYS,
  buildArInvoiceJournal,
  invoiceDateOfUtc,
  matchPayoutsToDeposits,
  normalizeStripeInvoice,
  windowById,
  windowFor,
  windowsForMonth,
  type BatchWindow,
  type StripeInvoice,
} from '@stripe-sage/core';
import {
  isDryRun,
  loadSecrets,
  log,
  OperatorStore,
  pick,
  QueuePublisher,
  require_,
  type OperatorLedgerRow,
  type SecretBag,
} from '@stripe-sage/aws';

import {
  MERCURY_DEPOSIT_WINDOW,
  PAYOUT_EVENT_WINDOW,
  depositsFromStore,
  payoutsForWindow,
} from '../../worker/src/bank-flow.js';
import {
  customerMapFrom,
  EDITABLE_SETTINGS,
  isEditableSetting,
  itemMapFrom,
  normalizeConfigFrom,
  tenantFrom,
  validateSetting,
} from '../../worker/src/config.js';

interface ApiGatewayEvent {
  readonly rawPath?: string;
  readonly requestContext?: { readonly http?: { readonly method?: string; readonly path?: string } };
  readonly headers?: Record<string, string | undefined>;
  readonly queryStringParameters?: Record<string, string | undefined>;
  readonly body?: string | null;
  readonly isBase64Encoded?: boolean;
}

interface ApiGatewayResult {
  readonly statusCode: number;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly isBase64Encoded?: boolean;
}

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), 'public');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function header(event: ApiGatewayEvent, name: string): string {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(event.headers ?? {})) {
    if (key.toLowerCase() === target) return value ?? '';
  }
  return '';
}

function requestPath(event: ApiGatewayEvent): string {
  return event.rawPath ?? event.requestContext?.http?.path ?? '/';
}

function requestMethod(event: ApiGatewayEvent): string {
  return (event.requestContext?.http?.method ?? 'GET').toUpperCase();
}

function json(statusCode: number, body: unknown): ApiGatewayResult {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, PUT, POST, OPTIONS',
    },
    body: JSON.stringify(body),
  };
}

function tokenOk(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

function presentedToken(event: ApiGatewayEvent): string {
  const auth = header(event, 'authorization');
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return header(event, 'x-dashboard-token').trim();
}

function parseBody(event: ApiGatewayEvent): unknown {
  const raw = event.body ?? '';
  const text = event.isBase64Encoded === true ? Buffer.from(raw, 'base64').toString('utf8') : raw;
  if (text.trim() === '') return {};
  return JSON.parse(text) as unknown;
}

function store(bag: SecretBag): OperatorStore {
  return new OperatorStore({
    eventTable: require_(bag, 'EVENT_TABLE_NAME'),
    ledgerTable: require_(bag, 'LEDGER_TABLE_NAME'),
    configTable: require_(bag, 'CONFIG_TABLE_NAME'),
  });
}

function exceptionKind(
  windowId: string,
  invoiceId: string,
  invoice: StripeInvoice | undefined,
  exceptions: Readonly<Record<string, string>>,
): string | undefined {
  if (exceptions[invoiceId] !== undefined) return exceptions[invoiceId];
  const rec = invoice as unknown as Record<string, unknown> | undefined;
  const related = rec?.['invoice'];
  if (typeof related === 'string' && exceptions[related] !== undefined) return exceptions[related];
  if (windowId === 'stripe:charge.failed' || windowId === 'stripe:invoice.payment_failed') {
    return 'charge_failed';
  }
  return undefined;
}

function looksLikeStripeInvoice(invoice: unknown): invoice is StripeInvoice {
  if (typeof invoice !== 'object' || invoice === null) return false;
  const rec = invoice as Record<string, unknown>;
  if (typeof rec['id'] !== 'string' || !rec['id'].startsWith('in_')) return false;
  if (typeof rec['customer'] !== 'string' || rec['customer'] === '') return false;
  if (typeof rec['created'] !== 'number') return false;
  if (typeof rec['currency'] !== 'string') return false;
  const lines = rec['lines'];
  if (typeof lines !== 'object' || lines === null) return false;
  return Array.isArray((lines as { data?: unknown }).data);
}

function resolveWindow(windowId: string | undefined): BatchWindow | { error: string } {
  if (windowId !== undefined && windowId.trim() !== '') {
    try {
      return windowById(windowId.trim());
    } catch (error) {
      const message = error instanceof BatchWindowError ? error.message : String(error);
      return { error: message };
    }
  }
  return windowFor(invoiceDateOfUtc(Math.floor(Date.now() / 1000)));
}

function ledgerCounts(rows: readonly OperatorLedgerRow[], prefix: string): {
  posted: number;
  pending: number;
  total: number;
} {
  const subset = rows.filter((row) => row.postingKey.startsWith(`${prefix}#`));
  return {
    posted: subset.filter((row) => row.state === 'posted').length,
    pending: subset.filter((row) => row.state === 'pending').length,
    total: subset.length,
  };
}

async function resolvedItemMap(ops: OperatorStore, bag: SecretBag): Promise<Map<string, string>> {
  const overlay = await ops.getMap('itemMap');
  return overlay !== undefined ? new Map(overlay) : itemMapFrom(bag);
}

async function jePreviewFor(
  bag: SecretBag,
  ops: OperatorStore,
  windowId: string,
  invoice: unknown,
): Promise<unknown> {
  if (!looksLikeStripeInvoice(invoice)) return undefined;
  try {
    const lines = normalizeStripeInvoice(invoice, {
      ...normalizeConfigFrom(bag),
      itemMap: await resolvedItemMap(ops, bag),
    });
    const window = /^\d{4}-\d{2}-W\d{1,2}$/.test(windowId)
      ? windowById(windowId)
      : windowFor(invoiceDateOfUtc(invoice.created));
    if (lines.length === 0) {
      return { ok: true, skipped: true, window, lines: [] };
    }
    const journal = buildArInvoiceJournal(lines, {
      postingDate: window.postingDate,
      description: window.description,
      tenant: tenantFrom(bag),
    });
    return {
      ok: true,
      skipped: false,
      window,
      lines: journal.map((line) => ({
        lineNo: line.lineNo,
        accountNo: line.accountNo,
        debitCents: line.debitCents,
        creditCents: line.creditCents,
        itemCode: line.itemCode,
        customerId: line.customerId,
        memo: line.memo,
        leg: line.source.leg,
      })),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function summarizeInvoice(invoice: StripeInvoice | undefined): Record<string, unknown> {
  if (invoice === undefined || typeof invoice !== 'object' || invoice === null) return {};
  const rec = invoice as unknown as Record<string, unknown>;
  const lines = rec['lines'];
  const lineData =
    typeof lines === 'object' && lines !== null && Array.isArray((lines as { data?: unknown }).data)
      ? ((lines as { data: { discount_amounts?: { amount: number }[] }[] }).data)
      : [];
  const discount = lineData.reduce(
    (sum, line) => sum + (line.discount_amounts ?? []).reduce((s, d) => s + d.amount, 0),
    0,
  );
  const eventType = rec['stripe_event_type'];
  const status = typeof rec['status'] === 'string' ? rec['status'] : undefined;
  return {
    ...(typeof rec['customer'] === 'string' ? { customer: rec['customer'] } : {}),
    status: typeof eventType === 'string' ? eventType : status,
    ...(typeof rec['currency'] === 'string' ? { currency: rec['currency'] } : {}),
    ...(typeof rec['total'] === 'number' ? { total: rec['total'] } : {}),
    lineCount: lineData.length,
    discountCents: discount,
  };
}

async function handleApi(
  bag: SecretBag,
  method: string,
  path: string,
  event: ApiGatewayEvent,
): Promise<ApiGatewayResult> {
  const ops = store(bag);
  const rest = path.replace(/^\/admin/, '') || '/';

  if (method === 'GET' && rest === '/session') {
    return json(200, { ok: true, role: 'admin' });
  }

  if (method === 'GET' && rest === '/overview') {
    const now = new Date();
    const current = windowFor(invoiceDateOfUtc(Math.floor(now.getTime() / 1000)));
    const monthWindows = windowsForMonth(now.getUTCFullYear(), now.getUTCMonth() + 1);
    const events = await ops.listEvents();
    const ledger = await ops.listLedger();
    const byWindow: Record<string, number> = {};
    for (const row of events) {
      byWindow[row.windowId] = (byWindow[row.windowId] ?? 0) + 1;
    }
    const queues = await queueDepth(bag);
    return json(200, {
      generatedAt: now.toISOString(),
      dryRun: isDryRun(bag),
      currentWindow: current,
      monthWindows: monthWindows.map((w) => ({ ...w, invoiceCount: byWindow[w.id] ?? 0 })),
      eventCount: events.length,
      ledgerPosted: ledger.filter((r) => r.state === 'posted').length,
      ledgerPending: ledger.filter((r) => r.state === 'pending').length,
      tenant: tenantFrom(bag),
      amountDerivation: pick(bag, 'AMOUNT_DERIVATION'),
      invoiceStatusRule: pick(bag, 'INVOICE_STATUS_RULE'),
      jeTiming: pick(bag, 'JE_TIMING'),
      demoDefaultItemCode: pick(bag, 'DEMO_DEFAULT_ITEM_CODE', '') ?? '',
      batchScheduleEnabled: (pick(bag, 'BATCH_SCHEDULE_ENABLED', 'false') ?? 'false') === 'true',
      queues,
    });
  }

  if (method === 'GET' && rest === '/events') {
    const windowId = event.queryStringParameters?.['windowId'];
    const rows = await ops.listEvents(windowId);
    const skipped = new Set(await ops.getSkipped());
    const exceptions = await ops.getExceptions();
    return json(200, {
      events: rows
        .map((row) => ({
          windowId: row.windowId,
          invoiceId: row.invoiceId,
          eventId: row.eventId,
          receivedAt: row.receivedAt,
          skipped: skipped.has(row.invoiceId),
          exception: exceptionKind(row.windowId, row.invoiceId, row.invoice, exceptions),
          ...summarizeInvoice(row.invoice),
        }))
        .sort((a, b) => (b.receivedAt ?? '').localeCompare(a.receivedAt ?? '')),
    });
  }

  const eventMatch = /^\/events\/([^/]+)\/([^/]+)$/.exec(rest);
  if (method === 'GET' && eventMatch !== null) {
    const windowId = decodeURIComponent(eventMatch[1]!);
    const invoiceId = decodeURIComponent(eventMatch[2]!);
    const row = await ops.getEvent(windowId, invoiceId);
    if (row === undefined) return json(404, { error: 'Invoice not in event store' });
    const ledger = (await ops.listLedger()).filter(
      (l) => l.postingKey.includes(`#${invoiceId}#`) || l.intacctRef === invoiceId,
    );
    const skipped = (await ops.getSkipped()).includes(invoiceId);
    const exceptions = await ops.getExceptions();
    const exception = exceptionKind(windowId, invoiceId, row.invoice, exceptions);
    const jePreview = await jePreviewFor(bag, ops, windowId, row.invoice);
    return json(200, { ...row, skipped, exception, ledger, ...(jePreview !== undefined ? { jePreview } : {}) });
  }

  if (method === 'GET' && rest === '/payout-matches') {
    const resolved = resolveWindow(event.queryStringParameters?.['windowId']);
    if ('error' in resolved) return json(400, { error: resolved.error });
    const needle = (pick(bag, 'MERCURY_COUNTERPARTY_PATTERN', 'STRIPE') ?? 'STRIPE').trim();
    const [payoutRows, depositRows, ledgerAll, lastRun] = await Promise.all([
      ops.listEvents(PAYOUT_EVENT_WINDOW),
      ops.listEvents(MERCURY_DEPOSIT_WINDOW),
      ops.listLedger(),
      ops.getEvent(`payout-match:${resolved.id}`, 'result'),
    ]);
    const payouts = payoutsForWindow(payoutRows, resolved);
    const deposits = depositsFromStore(depositRows);
    const match = matchPayoutsToDeposits(payouts, deposits, { counterpartyNeedle: needle });
    const bankLedger = ledgerAll.filter((row) => row.postingKey.startsWith('GL-BANK#'));
    const matchedIds = new Set(match.matched.map((row) => row.payout.payoutId));
    const usedDeposits = new Set(match.matched.map((row) => row.deposit.depositId));
    const payoutStatus = payouts.map((payout) => {
      const bankRows = bankLedger.filter((row) => row.postingKey.startsWith(`GL-BANK#${payout.payoutId}#`));
      const posted = bankRows.some((row) => row.state === 'posted');
      const pending = bankRows.some((row) => row.state === 'pending');
      const hit = match.matched.find((row) => row.payout.payoutId === payout.payoutId);
      return {
        ...payout,
        status: posted ? 'posted' : pending ? 'pending' : matchedIds.has(payout.payoutId) ? 'matched' : 'pending_match',
        depositId: hit?.deposit.depositId,
        ledger: bankRows,
      };
    });
    const lastInvoice = lastRun?.invoice as unknown as Record<string, unknown> | undefined;
    return json(200, {
      windowId: resolved.id,
      window: resolved,
      counterpartyNeedle: needle,
      dateSlackDays: DEFAULT_DATE_SLACK_DAYS,
      bankAccount: tenantFrom(bag).bankAccount ?? '',
      payouts: payoutStatus,
      deposits: deposits.map((deposit) => ({
        ...deposit,
        matchedTo: match.matched.find((row) => row.deposit.depositId === deposit.depositId)?.payout.payoutId,
        used: usedDeposits.has(deposit.depositId),
      })),
      matched: match.matched.map((row) => ({
        payoutId: row.payout.payoutId,
        depositId: row.deposit.depositId,
        amountCents: row.payout.amountCents,
        arrivalDate: row.payout.arrivalDate,
        postedDate: row.deposit.postedDate,
      })),
      pendingMatch: match.pendingMatch,
      lastRun:
        lastRun === undefined
          ? null
          : {
              receivedAt: lastRun.receivedAt,
              matched: lastInvoice?.['matched'] ?? [],
              pendingMatch: lastInvoice?.['pendingMatch'] ?? [],
            },
      ledger: bankLedger.filter((row) => row.windowId === resolved.id),
    });
  }

  if (method === 'GET' && rest === '/reconciliation') {
    const resolved = resolveWindow(event.queryStringParameters?.['windowId']);
    if ('error' in resolved) return json(400, { error: resolved.error });
    const [events, allLedger, exceptions, balanceRow, payoutRow, skipped] = await Promise.all([
      ops.listEvents(resolved.id),
      ops.listLedger(),
      ops.getExceptions(),
      ops.getEvent(`balance-control:${resolved.id}`, 'result'),
      ops.getEvent(`payout-match:${resolved.id}`, 'result'),
      ops.getSkipped(),
    ]);
    const windowLedger = allLedger.filter((row) => row.windowId === resolved.id);
    const balanceInvoice = balanceRow?.invoice as unknown as Record<string, unknown> | undefined;
    const payoutInvoice = payoutRow?.invoice as unknown as Record<string, unknown> | undefined;
    const windowExceptions = events
      .map((row) => ({
        invoiceId: row.invoiceId,
        kind: exceptionKind(row.windowId, row.invoiceId, row.invoice, exceptions),
      }))
      .filter((row) => row.kind !== undefined);
    return json(200, {
      generatedAt: new Date().toISOString(),
      windowId: resolved.id,
      window: resolved,
      dryRun: isDryRun(bag),
      tenant: tenantFrom(bag),
      queues: await queueDepth(bag),
      ledger: {
        glAr: ledgerCounts(windowLedger, 'GL-AR'),
        glActivity: ledgerCounts(windowLedger, 'GL-ACTIVITY'),
        glBank: ledgerCounts(windowLedger, 'GL-BANK'),
        glBalance: ledgerCounts(windowLedger, 'GL-BALANCE'),
        sageArInvoice: ledgerCounts(allLedger, 'SAGE-ARINV'),
        sageCash: ledgerCounts(allLedger, 'SAGE-CASH'),
        sageStripe: ledgerCounts(allLedger, 'SAGE-STRIPE'),
      },
      events: {
        invoices: events.filter((row) => row.invoiceId.startsWith('in_')).length,
        skippedInWindow: events.filter((row) => skipped.includes(row.invoiceId)).length,
      },
      exceptions: windowExceptions,
      allExceptions: Object.entries(exceptions).map(([invoiceId, kind]) => ({ invoiceId, kind })),
      balanceControl:
        balanceRow === undefined
          ? null
          : {
              receivedAt: balanceRow.receivedAt,
              residualCents: balanceInvoice?.['residualCents'],
              reason: balanceInvoice?.['reason'],
              posted: balanceInvoice?.['posted'],
              summary: balanceInvoice?.['summary'],
            },
      payoutMatch:
        payoutRow === undefined
          ? null
          : {
              receivedAt: payoutRow.receivedAt,
              matched: payoutInvoice?.['matched'] ?? [],
              pendingMatch: payoutInvoice?.['pendingMatch'] ?? [],
            },
    });
  }

  if (method === 'GET' && rest === '/ledger') {
    const rows = await ops.listLedger();
    return json(200, {
      ledger: rows.sort((a, b) => (b.postedAt ?? b.claimedAt ?? '').localeCompare(a.postedAt ?? a.claimedAt ?? '')),
    });
  }

  if (method === 'GET' && rest === '/settings') {
    const overrides = (await ops.getSettings()) ?? {};
    return json(200, {
      settings: EDITABLE_SETTINGS.map((name) => ({
        name,
        // What the worker will actually use, and where it came from.
        value: overrides[name] ?? pick(bag, name, '') ?? '',
        deployed: pick(bag, name, '') ?? '',
        source: overrides[name] !== undefined && overrides[name] !== '' ? 'dashboard' : 'deploy',
      })),
    });
  }

  if (method === 'PUT' && rest === '/settings') {
    const body = parseBody(event) as { entries?: unknown };
    const entries = asStringMap(body.entries, true);
    if (entries === undefined) return json(400, { error: 'Body must be { entries: { NAME: "value" } }' });

    // Validate before storing. A value the worker would choke on is refused
    // here, so a bad edit cannot take the pipeline down between invocations.
    for (const [name, value] of Object.entries(entries)) {
      if (!isEditableSetting(name)) {
        return json(400, { error: `${name} is not an editable setting` });
      }
      // '' means "clear this override", not "set it to empty" — so there is
      // nothing to validate. Validating it rejected the clear and left the old
      // value in place, which looks like a save that silently did nothing.
      if (value === '') continue;
      try {
        validateSetting(name, value);
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : String(error) });
      }
    }

    // Merge, never replace. A PUT naming one setting must not discard the
    // others: sending {AMOUNT_DERIVATION} once silently reverted DRY_RUN from
    // an operator's `false` back to the deploy default, which is precisely the
    // setting that decides whether the next event writes to a real ledger.
    //
    // An empty value clears an override explicitly, so reverting to the
    // deployed value stays possible without relying on omission to mean it.
    const before = (await ops.getSettings()) ?? {};
    const merged: Record<string, string> = { ...before };
    for (const [name, value] of Object.entries(entries)) {
      if (value === '') delete merged[name];
      else merged[name] = value;
    }
    await ops.putSettings(merged);
    // Deliberately loud: DRY_RUN is in this set, and a change to it decides
    // whether the next event writes to a real ledger.
    log.warn('dashboard_settings_updated', {
      before,
      after: entries,
      changed: Object.keys(entries).filter((k) => before[k] !== entries[k]),
    });
    return json(200, { ok: true, settings: merged });
  }

  if (method === 'GET' && rest === '/mappings') {
    const itemOverlay = await ops.getMap('itemMap');
    const customerOverlay = await ops.getMap('customerMap');
    const itemMap = Object.fromEntries(itemOverlay ?? itemMapFrom(bag));
    const customerMap = Object.fromEntries(customerOverlay ?? customerMapFrom(bag));
    return json(200, {
      itemMap,
      customerMap,
      itemMapSource: itemOverlay === undefined ? 'secret' : 'dashboard',
      customerMapSource: customerOverlay === undefined ? 'secret' : 'dashboard',
      skipped: await ops.getSkipped(),
    });
  }

  if (method === 'PUT' && rest === '/mappings/items') {
    const body = parseBody(event) as { entries?: unknown };
    const entries = asStringMap(body.entries);
    if (entries === undefined) return json(400, { error: 'Body must be { entries: { id: "PR-xxx" } }' });
    await ops.putMap('itemMap', entries);
    log.info('dashboard_item_map_updated', { count: Object.keys(entries).length });
    return json(200, { ok: true, count: Object.keys(entries).length, source: 'dashboard' });
  }

  if (method === 'PUT' && rest === '/mappings/customers') {
    const body = parseBody(event) as { entries?: unknown };
    const entries = asStringMap(body.entries);
    if (entries === undefined) return json(400, { error: 'Body must be { entries: { sageId: "cus_…" } }' });
    await ops.putMap('customerMap', entries);
    log.info('dashboard_customer_map_updated', { count: Object.keys(entries).length });
    return json(200, { ok: true, count: Object.keys(entries).length, source: 'dashboard' });
  }

  if (method === 'PUT' && rest === '/skip') {
    const body = parseBody(event) as { invoiceId?: unknown; skipped?: unknown };
    const invoiceId = typeof body.invoiceId === 'string' ? body.invoiceId : '';
    if (invoiceId === '') return json(400, { error: 'invoiceId is required' });
    const current = new Set(await ops.getSkipped());
    if (body.skipped === false) current.delete(invoiceId);
    else current.add(invoiceId);
    await ops.putSkipped([...current]);
    log.info('dashboard_skip_updated', { invoiceId, skipped: current.has(invoiceId) });
    return json(200, { ok: true, skipped: current.has(invoiceId) });
  }

  if (method === 'POST' && rest === '/replay') {
    return replay(bag, ops, parseBody(event));
  }

  return json(404, { error: `No admin route ${method} ${rest}` });
}

async function replay(bag: SecretBag, ops: OperatorStore, raw: unknown): Promise<ApiGatewayResult> {
  const body = raw as {
    kind?: string;
    windowId?: string;
    invoiceId?: string;
    sageInvoiceKey?: string;
    depositId?: string;
    amountCents?: number;
    postedDate?: string;
    counterparty?: string;
    startDate?: string;
    endDate?: string;
  };
  const publisher = new QueuePublisher();
  const kind = body.kind ?? 'invoice';

  if (kind === 'batch') {
    const windowId = body.windowId ?? '';
    if (windowId === '') return json(400, { error: 'windowId is required' });
    const messageId = await publisher.enqueue({ mode: 'batch', windowId });
    log.info('dashboard_replay_batch', { windowId, messageId });
    return json(202, { queued: true, kind, windowId, messageId });
  }

  if (kind === 'sage-to-stripe') {
    const sageInvoiceKey = body.sageInvoiceKey ?? '';
    if (sageInvoiceKey === '') return json(400, { error: 'sageInvoiceKey is required' });
    const messageId = await publisher.enqueue({ mode: 'sage-to-stripe', sageInvoiceKey });
    log.info('dashboard_replay_sage_to_stripe', { sageInvoiceKey, messageId });
    return json(202, { queued: true, kind, sageInvoiceKey, messageId });
  }

  if (kind === 'activity' || kind === 'balance-control' || kind === 'request-reports' || kind === 'bank-payout') {
    const windowId = body.windowId ?? '';
    if (windowId === '') return json(400, { error: 'windowId is required' });
    const messageId = await publisher.enqueue({ mode: kind, windowId });
    log.info('dashboard_queue_activity', { kind, windowId, messageId });
    return json(202, { queued: true, kind, windowId, messageId });
  }

  if (kind === 'mercury-ingest') {
    const startDate = body.startDate?.trim() || undefined;
    const endDate = body.endDate?.trim() || undefined;
    const messageId = await publisher.enqueue({
      mode: 'mercury-ingest',
      ...(startDate !== undefined ? { startDate } : {}),
      ...(endDate !== undefined ? { endDate } : {}),
    });
    log.info('dashboard_mercury_ingest', { startDate, endDate, messageId });
    return json(202, { queued: true, kind, startDate, endDate, messageId });
  }

  if (kind === 'mercury-deposit') {
    const depositId = body.depositId?.trim() ?? '';
    const postedDate = body.postedDate?.trim() ?? '';
    const amountCents = body.amountCents;
    const counterparty = (body.counterparty ?? 'STRIPE').trim() || 'STRIPE';
    if (depositId === '' || postedDate === '' || typeof amountCents !== 'number' || amountCents <= 0) {
      return json(400, { error: 'depositId, amountCents, and postedDate are required' });
    }
    const messageId = await publisher.enqueue({
      mode: 'mercury-deposit',
      depositId,
      amountCents,
      postedDate,
      counterparty,
    });
    log.info('dashboard_mercury_deposit', { depositId, amountCents, postedDate, messageId });
    return json(202, { queued: true, kind, depositId, amountCents, postedDate, messageId });
  }

  if (kind === 'invoice') {
    const windowId = body.windowId ?? '';
    const invoiceId = body.invoiceId ?? '';
    if (windowId === '' || invoiceId === '') return json(400, { error: 'windowId and invoiceId are required' });
    const row = await ops.getEvent(windowId, invoiceId);
    if (row === undefined) return json(404, { error: 'Invoice not in event store — cannot replay' });
    const skipped = await ops.getSkipped();
    if (skipped.includes(invoiceId)) {
      await ops.putSkipped(skipped.filter((id) => id !== invoiceId));
    }
    if (windowId.startsWith('stripe:')) {
      const eventType = windowId.slice('stripe:'.length);
      const object = (row.invoice ?? {}) as unknown as Record<string, unknown>;
      const messageId = await publisher.enqueue({
        mode: 'stripe-event',
        eventId: `replay_${row.eventId}`,
        eventType,
        objectId: row.invoiceId,
        object,
      });
      log.info('dashboard_replay_stripe_event', { invoiceId, windowId, eventType, messageId });
      return json(202, { queued: true, kind: 'stripe-event', invoiceId, windowId, messageId });
    }
    const messageId = await publisher.enqueue({
      mode: 'invoice',
      eventId: `replay_${row.eventId}`,
      invoiceId: row.invoiceId,
      windowId: row.windowId,
      invoice: row.invoice,
    });
    log.info('dashboard_replay_invoice', { invoiceId, windowId, messageId });
    return json(202, { queued: true, kind, invoiceId, windowId, messageId });
  }

  return json(400, { error: `Unknown replay kind ${kind}` });
}

async function queueDepth(bag: SecretBag): Promise<{ queue: number; dlq: number }> {
  const url = pick(bag, 'SQS_QUEUE_URL');
  const dlq = pick(bag, 'DLQ_QUEUE_URL');
  const client = new SQSClient({});
  const read = async (queueUrl: string | undefined): Promise<number> => {
    if (queueUrl === undefined || queueUrl === '') return 0;
    const result = await client.send(
      new GetQueueAttributesCommand({
        QueueUrl: queueUrl,
        AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
      }),
    );
    const visible = Number(result.Attributes?.['ApproximateNumberOfMessages'] ?? 0);
    const inflight = Number(result.Attributes?.['ApproximateNumberOfMessagesNotVisible'] ?? 0);
    return visible + inflight;
  };
  try {
    return { queue: await read(url), dlq: await read(dlq) };
  } catch (error) {
    log.warn('dashboard_queue_depth_failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { queue: 0, dlq: 0 };
  }
}

/**
 * `keepEmpty` matters for settings, where '' means "clear this override" and
 * dropping it turned a clear into a silent no-op. For the mapping endpoints an
 * empty value is just a blank cell, so they keep the filtering.
 */
function asStringMap(raw: unknown, keepEmpty = false): Record<string, string> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const k = key.trim();
    const v = String(value).trim();
    if (k === '' || (v === '' && !keepEmpty)) continue;
    out[k] = v;
  }
  return out;
}

function serveStatic(path: string): ApiGatewayResult {
  const relative =
    path === '/dashboard' || path === '/dashboard/' ? 'index.html' : path.replace(/^\/dashboard\/?/, '');
  const safe = normalize(relative).replace(/^(\.\.(\/|\\|$))+/, '');
  let filePath = join(PUBLIC_DIR, safe);
  if (!normalize(filePath).startsWith(normalize(PUBLIC_DIR))) {
    return json(400, { error: 'Bad path' });
  }
  if (!existsSync(filePath)) {
    if (safe.includes('.')) return json(404, { error: 'Not found' });
    filePath = join(PUBLIC_DIR, 'index.html');
  }
  const resolved = filePath;
  if (!existsSync(resolved)) {
    return json(404, { error: 'Dashboard UI is not bundled in this Lambda' });
  }
  const ext = extname(resolved);
  const body = readFileSync(resolved);
  const binary = ext === '.ico' || ext === '.woff' || ext === '.woff2';
  return {
    statusCode: 200,
    headers: {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    },
    body: binary ? body.toString('base64') : body.toString('utf8'),
    ...(binary ? { isBase64Encoded: true } : {}),
  };
}

export async function handler(event: ApiGatewayEvent): Promise<ApiGatewayResult> {
  const method = requestMethod(event);
  const path = requestPath(event);

  if (method === 'OPTIONS') {
    return json(204, {});
  }

  if (path === '/' || path === '') {
    return {
      statusCode: 302,
      headers: { Location: '/dashboard/' },
      body: '',
    };
  }

  if (path === '/dashboard' || path.startsWith('/dashboard/')) {
    return serveStatic(path);
  }

  if (!path.startsWith('/admin')) {
    return json(404, { error: 'Not found' });
  }

  try {
    const bag = await loadSecrets();
    const expected = require_(bag, 'DASHBOARD_TOKEN');
    if (!tokenOk(presentedToken(event), expected)) {
      log.warn('dashboard_unauthorized', { path });
      return json(401, { error: 'Unauthorized' });
    }
    return await handleApi(bag, method, path, event);
  } catch (error) {
    log.error('dashboard_failed', {
      path,
      error: error instanceof Error ? error.message : String(error),
    });
    return json(500, { error: 'Internal processing error' });
  }
}
