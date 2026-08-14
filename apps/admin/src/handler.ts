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
  invoiceDateOfUtc,
  windowFor,
  windowsForMonth,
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
  type SecretBag,
} from '@stripe-sage/aws';

import { customerMapFrom, itemMapFrom, tenantFrom } from '../../worker/src/config.js';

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

function summarizeInvoice(invoice: StripeInvoice | undefined): Record<string, unknown> {
  if (invoice === undefined) return {};
  const discount = (invoice.lines.data ?? []).reduce(
    (sum, line) => sum + (line.discount_amounts ?? []).reduce((s, d) => s + d.amount, 0),
    0,
  );
  return {
    customer: invoice.customer,
    status: invoice.status,
    currency: invoice.currency,
    total: invoice.total,
    lineCount: invoice.lines.data.length,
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
      demoDefaultItemCode: pick(bag, 'DEMO_DEFAULT_ITEM_CODE', '') ?? '',
      batchScheduleEnabled: (pick(bag, 'BATCH_SCHEDULE_ENABLED', 'false') ?? 'false') === 'true',
      queues,
    });
  }

  if (method === 'GET' && rest === '/events') {
    const windowId = event.queryStringParameters?.['windowId'];
    const rows = await ops.listEvents(windowId);
    const skipped = new Set(await ops.getSkipped());
    return json(200, {
      events: rows
        .map((row) => ({
          windowId: row.windowId,
          invoiceId: row.invoiceId,
          eventId: row.eventId,
          receivedAt: row.receivedAt,
          skipped: skipped.has(row.invoiceId),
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
    return json(200, { ...row, skipped, ledger });
  }

  if (method === 'GET' && rest === '/ledger') {
    const rows = await ops.listLedger();
    return json(200, {
      ledger: rows.sort((a, b) => (b.postedAt ?? b.claimedAt ?? '').localeCompare(a.postedAt ?? a.claimedAt ?? '')),
    });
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

function asStringMap(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const k = key.trim();
    const v = String(value).trim();
    if (k === '' || v === '') continue;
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
