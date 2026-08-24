import { useEffect, useState, type FormEvent, type ReactNode } from 'react';

import { ApiError, api, clearToken, getToken, setToken } from './api';
import type {
  EventDetail,
  EventRow,
  LedgerRow,
  Mappings,
  OperatorSetting,
  ReadOnlyRule,
  Overview,
  PayoutMatches,
  Reconciliation,
} from './types';

function useHash(): string {
  const [hash, setHash] = useState(() => window.location.hash.replace(/^#/, '') || '/');
  useEffect(() => {
    const onChange = (): void => setHash(window.location.hash.replace(/^#/, '') || '/');
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return hash.startsWith('/') ? hash : `/${hash}`;
}

export function App(): ReactNode {
  const hash = useHash();
  const [authed, setAuthed] = useState(getToken() !== '');
  const [authError, setAuthError] = useState('');

  useEffect(() => {
    if (!authed) return;
    api('/admin/session').catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 401) {
        clearToken();
        setAuthed(false);
      }
    });
  }, [authed]);

  if (!authed) {
    return (
      <div className="login">
        <div className="muted" style={{ letterSpacing: '0.08em', textTransform: 'uppercase', fontSize: 11 }}>
          Emergence · AutoHub
        </div>
        <h1>Stripe ↔ Sage operator</h1>
        <p className="muted">Enter the dashboard token from Secrets Manager (<code>DASHBOARD_TOKEN</code>).</p>
        <form
          onSubmit={(event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const token = String(data.get('token') ?? '').trim();
            setToken(token);
            api('/admin/session')
              .then(() => {
                setAuthError('');
                setAuthed(true);
              })
              .catch((error: unknown) => {
                clearToken();
                setAuthError(error instanceof Error ? error.message : 'Sign-in failed');
              });
          }}
        >
          <input name="token" type="password" placeholder="Dashboard token" style={{ width: '100%', margin: '12px 0' }} />
          {authError !== '' && <div className="error">{authError}</div>}
          <button className="btn" type="submit">
            Open dashboard
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="shell">
      <nav className="nav">
        <h1>Stripe ↔ Sage</h1>
        <div className="sub">Operator dashboard</div>
        <NavLink href="#/" current={hash === '/'}>
          Overview
        </NavLink>
        <NavLink href="#/events" current={hash.startsWith('/events')}>
          Events
        </NavLink>
        <NavLink href="#/ledger" current={hash.startsWith('/ledger')}>
          Ledger
        </NavLink>
        <NavLink href="#/mappings/items" current={hash.startsWith('/mappings/items')}>
          Item map
        </NavLink>
        <NavLink href="#/mappings/customers" current={hash.startsWith('/mappings/customers')}>
          Customer map
        </NavLink>
        <NavLink href="#/rules" current={hash.startsWith('/rules')}>
          Rules
        </NavLink>
        <NavLink href="#/reconciliation" current={hash.startsWith('/reconciliation')}>
          Reconciliation
        </NavLink>
        <NavLink href="#/payouts" current={hash.startsWith('/payouts')}>
          Payout matches
        </NavLink>
        <div className="foot">
          Leg A AR + activity + matched bank payout.
          <br />
          <button
            className="btn secondary"
            style={{ marginTop: 10, width: '100%' }}
            onClick={() => {
              clearToken();
              setAuthed(false);
            }}
          >
            Sign out
          </button>
        </div>
      </nav>
      <main className="main">
        <Router hash={hash} />
      </main>
    </div>
  );
}

function NavLink({ href, current, children }: { href: string; current: boolean; children: ReactNode }): ReactNode {
  return (
    <a href={href} className={current ? 'active' : ''}>
      {children}
    </a>
  );
}

function Router({ hash }: { hash: string }): ReactNode {
  const eventMatch = /^\/events\/([^/]+)\/([^/]+)$/.exec(hash);
  if (hash === '/') return <OverviewPage />;
  if (eventMatch !== null) {
    return <EventDetailPage windowId={decodeURIComponent(eventMatch[1]!)} invoiceId={decodeURIComponent(eventMatch[2]!)} />;
  }
  if (hash.startsWith('/events')) return <EventsPage />;
  if (hash.startsWith('/ledger')) return <LedgerPage />;
  if (hash.startsWith('/mappings/items')) return <MapPage kind="items" />;
  if (hash.startsWith('/mappings/customers')) return <MapPage kind="customers" />;
  if (hash.startsWith('/rules')) return <RulesPage />;
  if (hash.startsWith('/reconciliation')) return <ReconciliationPage />;
  if (hash.startsWith('/payouts')) return <PayoutMatchesPage />;
  return <OverviewPage />;
}

function useLoad<T>(loader: () => Promise<T>, deps: unknown[]): { data: T | undefined; error: string; reload: () => void } {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState('');
  const reload = (): void => {
    loader()
      .then((value) => {
        setData(value);
        setError('');
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Load failed'));
  };
  useEffect(() => {
    reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return { data, error, reload };
}

function formatCents(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return '—';
  return (cents / 100).toLocaleString(undefined, { style: 'currency', currency: 'USD' });
}

function hashWindow(): string {
  return new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('window') ?? '';
}

function OverviewPage(): ReactNode {
  const { data, error } = useLoad(() => api<Overview>('/admin/overview'), []);
  if (error !== '') return <p className="error">{error}</p>;
  if (data === undefined) return <p className="muted">Loading…</p>;
  return (
    <>
      <div className="top">
        <div>
          <h2>Overview</h2>
          <div className="muted">Live connector state · {new Date(data.generatedAt).toLocaleString()}</div>
        </div>
        <span className={`pill ${data.dryRun ? 'warn' : 'ok'}`}>{data.dryRun ? 'DRY RUN' : 'LIVE POSTING'}</span>
      </div>
      <div className="cards">
        <div className="card">
          <div className="label">Current window</div>
          <div className="value">{data.currentWindow.id}</div>
          <div className="hint">
            {data.currentWindow.start} → {data.currentWindow.end}
          </div>
        </div>
        <div className="card">
          <div className="label">Invoices stored</div>
          <div className="value">{data.eventCount}</div>
        </div>
        <div className="card">
          <div className="label">Ledger posted</div>
          <div className="value">{data.ledgerPosted}</div>
          <div className="hint">{data.ledgerPending} pending</div>
        </div>
        <div className="card">
          <div className="label">SQS / DLQ</div>
          <div className="value">
            {data.queues.queue} / {data.queues.dlq}
          </div>
        </div>
      </div>
      <div className="panel">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <strong>This month’s windows</strong>
          <span className="muted">Monday batch schedule: {data.batchScheduleEnabled ? 'on' : 'off'}</span>
        </div>
        <table>
          <thead>
            <tr>
              <th>Window</th>
              <th>Dates</th>
              <th>Invoices</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {data.monthWindows.map((w) => (
              <tr key={w.id}>
                <td className="mono">{w.id}</td>
                <td>
                  {w.start} → {w.end}
                </td>
                <td>{w.invoiceCount ?? 0}</td>
                <td>
                  <a href={`#/events?window=${encodeURIComponent(w.id)}`}>View</a>
                  {' · '}
                  <button
                    className="btn secondary"
                    onClick={() => {
                      void api('/admin/replay', {
                        method: 'POST',
                        body: JSON.stringify({ kind: 'batch', windowId: w.id }),
                      }).then(() => alert(`Queued batch close for ${w.id}`));
                    }}
                  >
                    Close window
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="panel">
        <strong>Tenant</strong>
        <p className="muted">
          {data.tenant.name} · journal <code>{data.tenant.journal}</code> · AR <code>{data.tenant.arAccount}</code> ·
          deferred <code>{data.tenant.deferredRevenueAccount}</code> · wallet{' '}
          <code>{data.tenant.stripeBalanceAccount ?? '10022'}</code> · fees{' '}
          <code>{data.tenant.feeAccount ?? '67010'}</code> · location <code>{data.tenant.locationId}</code>
        </p>
      </div>
    </>
  );
}

function EventsPage(): ReactNode {
  const initialWindow = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('window') ?? '';
  const [windowId, setWindowId] = useState(initialWindow);
  const qs = windowId === '' ? '' : `?windowId=${encodeURIComponent(windowId)}`;
  const { data, error, reload } = useLoad(() => api<{ events: EventRow[] }>(`/admin/events${qs}`), [windowId]);
  return (
    <>
      <div className="top">
        <div>
          <h2>Events</h2>
          <div className="muted">
            Stripe events only (refresh after a few seconds). A Sage post does not show here until
            Stripe fires <code>invoice.finalized</code>. To confirm Sage → Stripe, open Ledger for{' '}
            <code>SAGE-STRIPE#…</code>, or Stripe Invoices — newest Open, description{' '}
            <code>Sage invoice …</code> (not the Sage INV number).
          </div>
        </div>
        <div className="row">
          <input
            type="text"
            placeholder="Filter window e.g. 2026-08-W3"
            value={windowId}
            onChange={(e) => setWindowId(e.target.value)}
          />
          <button className="btn secondary" onClick={reload}>
            Refresh
          </button>
        </div>
      </div>
      {error !== '' && <p className="error">{error}</p>}
      <div className="panel">
        <table>
          <thead>
            <tr>
              <th>Invoice</th>
              <th>Window</th>
              <th>Customer</th>
              <th>Status</th>
              <th>Total ¢</th>
              <th>Received</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {(data?.events ?? []).map((row) => (
              <tr key={`${row.windowId}:${row.invoiceId}`}>
                <td className="mono">
                  <a href={`#/events/${encodeURIComponent(row.windowId)}/${encodeURIComponent(row.invoiceId)}`}>
                    {row.invoiceId}
                  </a>
                  {row.skipped === true ? (
                    <>
                      {' '}
                      <span className="pill warn">skipped</span>
                    </>
                  ) : null}
                  {row.exception !== undefined && row.exception !== '' ? (
                    <>
                      {' '}
                      <span className="pill bad">{row.exception}</span>
                    </>
                  ) : null}
                </td>
                <td className="mono">{row.windowId}</td>
                <td className="mono">{row.customer}</td>
                <td>{row.status}</td>
                <td>{row.total}</td>
                <td className="muted">{row.receivedAt?.replace('T', ' ').slice(0, 19)}</td>
                <td>
                  <button
                    className="btn secondary"
                    onClick={() => {
                      void api('/admin/replay', {
                        method: 'POST',
                        body: JSON.stringify({ kind: 'invoice', windowId: row.windowId, invoiceId: row.invoiceId }),
                      }).then(() => alert('Queued'));
                    }}
                  >
                    Replay
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {data?.events.length === 0 && <p className="muted">No invoices in this filter.</p>}
      </div>
    </>
  );
}

function EventDetailPage({ windowId, invoiceId }: { windowId: string; invoiceId: string }): ReactNode {
  const { data, error, reload } = useLoad(
    () => api<EventDetail>(`/admin/events/${encodeURIComponent(windowId)}/${encodeURIComponent(invoiceId)}`),
    [windowId, invoiceId],
  );
  if (error !== '') return <p className="error">{error}</p>;
  if (data === undefined) return <p className="muted">Loading…</p>;
  return (
    <>
      <div className="top">
        <div>
          <h2 className="mono">{data.invoiceId}</h2>
          <div className="muted">
            {data.windowId} · {data.eventId}
            {data.skipped === true ? ' · skipped' : ''}
            {data.exception !== undefined && data.exception !== '' ? ` · ${data.exception}` : ''}
          </div>
        </div>
        <div className="row">
          <button
            className="btn"
            onClick={() => {
              void api('/admin/replay', {
                method: 'POST',
                body: JSON.stringify({ kind: 'invoice', windowId, invoiceId }),
              }).then(() => {
                alert('Queued for the worker');
                reload();
              });
            }}
          >
            Replay to Sage
          </button>
          <button
            className="btn secondary"
            onClick={() => {
              void api('/admin/skip', {
                method: 'PUT',
                body: JSON.stringify({ invoiceId, skipped: data.skipped !== true }),
              }).then(reload);
            }}
          >
            {data.skipped === true ? 'Unskip' : 'Skip posting'}
          </button>
        </div>
      </div>
      <div className="panel">
        <strong>JE preview</strong>
        {data.jePreview === undefined ? (
          <p className="muted">Not a Stripe invoice — no GL-AR preview.</p>
        ) : data.jePreview.ok === false ? (
          <p className="error">{data.jePreview.error}</p>
        ) : data.jePreview.skipped === true || (data.jePreview.lines ?? []).length === 0 ? (
          <p className="muted">
            Normalizer skipped this invoice (excluded customer or status rule). Window{' '}
            <code>{data.jePreview.window?.id}</code>.
          </p>
        ) : (
          <>
            <p className="muted">
              {data.jePreview.window?.id} · posting {data.jePreview.window?.postingDate} ·{' '}
              {data.jePreview.window?.description}
            </p>
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>Account</th>
                  <th>Debit</th>
                  <th>Credit</th>
                  <th>Item</th>
                  <th>Customer</th>
                  <th>Memo</th>
                  <th>Leg</th>
                </tr>
              </thead>
              <tbody>
                {(data.jePreview.lines ?? []).map((line) => (
                  <tr key={line.lineNo}>
                    <td>{line.lineNo}</td>
                    <td className="mono">{line.accountNo}</td>
                    <td>{formatCents(line.debitCents)}</td>
                    <td>{formatCents(line.creditCents)}</td>
                    <td className="mono">{line.itemCode}</td>
                    <td className="mono">{line.customerId}</td>
                    <td className="mono">{line.memo}</td>
                    <td>{line.leg}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
      <div className="panel">
        <strong>Ledger lines</strong>
        <LedgerTable rows={data.ledger} />
      </div>
      <div className="panel">
        <strong>Stored Stripe invoice</strong>
        <pre>{JSON.stringify(data.invoice, null, 2)}</pre>
      </div>
    </>
  );
}

function LedgerPage(): ReactNode {
  const { data, error } = useLoad(() => api<{ ledger: LedgerRow[] }>('/admin/ledger'), []);
  return (
    <>
      <h2>Posting ledger</h2>
      <p className="muted">Idempotency record — posted lines will never post twice.</p>
      {error !== '' && <p className="error">{error}</p>}
      <div className="panel">
        <LedgerTable rows={data?.ledger ?? []} />
      </div>
    </>
  );
}

function LedgerTable({ rows }: { rows: readonly LedgerRow[] }): ReactNode {
  if (rows.length === 0) return <p className="muted">No ledger rows.</p>;
  return (
    <table>
      <thead>
        <tr>
          <th>Key</th>
          <th>State</th>
          <th>Window</th>
          <th>Intacct / Stripe ref</th>
          <th>Posted</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.postingKey}>
            <td className="mono">{row.postingKey}</td>
            <td>
              <span className={`pill ${row.state === 'posted' ? 'ok' : 'warn'}`}>{row.state}</span>
            </td>
            <td className="mono">{row.windowId}</td>
            <td className="mono">{row.intacctRef}</td>
            <td className="muted">{row.postedAt?.replace('T', ' ').slice(0, 19)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function MapPage({ kind }: { kind: 'items' | 'customers' }): ReactNode {
  const { data, error, reload } = useLoad(() => api<Mappings>('/admin/mappings'), []);
  const sourceMap = kind === 'items' ? data?.itemMap : data?.customerMap;
  const sourceLabel = kind === 'items' ? data?.itemMapSource : data?.customerMapSource;
  const [rows, setRows] = useState<[string, string][]>([]);
  const [status, setStatus] = useState('');
  useEffect(() => {
    if (sourceMap !== undefined) setRows(Object.entries(sourceMap));
  }, [sourceMap]);

  const title = kind === 'items' ? 'Stripe → Sage item map' : 'Sage → Stripe customer map';
  const hint =
    kind === 'items'
      ? 'Price id wins over product id. Unmapped Stripe lines fail loud (or use the demo default item).'
      : 'Only needed when the Sage customer is not already a Stripe cus_* id.';

  return (
    <>
      <div className="top">
        <div>
          <h2>{title}</h2>
          <div className="muted">
            {hint} Source: <strong>{sourceLabel ?? '…'}</strong>
          </div>
        </div>
        <div className="row">
          <button className="btn secondary" onClick={() => setRows((r) => [...r, ['', '']])}>
            Add row
          </button>
          <button
            className="btn"
            onClick={() => {
              const entries: Record<string, string> = {};
              for (const [k, v] of rows) {
                if (k.trim() !== '' && v.trim() !== '') entries[k.trim()] = v.trim();
              }
              const path = kind === 'items' ? '/admin/mappings/items' : '/admin/mappings/customers';
              void api(path, { method: 'PUT', body: JSON.stringify({ entries }) })
                .then(() => {
                  setStatus('Saved. Worker picks this up on the next invoice.');
                  reload();
                })
                .catch((err: unknown) => setStatus(err instanceof Error ? err.message : 'Save failed'));
            }}
          >
            Save
          </button>
        </div>
      </div>
      {error !== '' && <p className="error">{error}</p>}
      {status !== '' && <div className="banner">{status}</div>}
      <div className="panel">
        <div className="map-grid" style={{ fontSize: 11, color: 'var(--muted)', textTransform: 'uppercase' }}>
          <div>{kind === 'items' ? 'Stripe price / product' : 'Sage customer'}</div>
          <div>{kind === 'items' ? 'Sage item (PR-xxx)' : 'Stripe cus_*'}</div>
          <div></div>
        </div>
        {rows.map((pair, index) => (
          <div className="map-grid" key={String(index)}>
            <input
              value={pair[0]}
              onChange={(e) =>
                setRows((r) => r.map((row, i) => (i === index ? [e.target.value, row[1]] : row)))
              }
            />
            <input
              value={pair[1]}
              onChange={(e) =>
                setRows((r) => r.map((row, i) => (i === index ? [row[0], e.target.value] : row)))
              }
            />
            <button className="btn secondary" onClick={() => setRows((r) => r.filter((_, i) => i !== index))}>
              Remove
            </button>
          </div>
        ))}
      </div>
    </>
  );
}

function BankPayoutPanel({
  windowId,
  windowStart,
  onMsg,
  bankAccount,
  needle,
}: {
  windowId: string;
  windowStart?: string;
  onMsg: (msg: string) => void;
  bankAccount?: string;
  needle?: string;
}): ReactNode {
  const [depositId, setDepositId] = useState(`dep_${Date.now()}`);
  const [amount, setAmount] = useState('1.00');
  const [postedDate, setPostedDate] = useState(new Date().toISOString().slice(0, 10));
  const [counterparty, setCounterparty] = useState(needle ?? 'STRIPE');
  const [startDate, setStartDate] = useState(windowStart ?? '');
  const [endDate, setEndDate] = useState('');
  const cents = Math.round(Number(amount) * 100);
  return (
    <div className="panel">
      <strong>Mercury ingest and bank payout</strong>
      <p className="muted">
        Posts Dr {bankAccount || '10000'} / Cr 10022 only when a stored <code>payout.paid</code> matches a
        Mercury credit (same cents, counterparty contains <code>{needle || 'STRIPE'}</code>, dates within 3
        days). Unmatched payouts stay <code>pending_match</code>. Ingest live Mercury credits, or seed a
        deposit for a sandbox click-test. Live DRY_RUN applies.
      </p>
      <div className="row">
        <input
          type="text"
          placeholder="Ingest start YYYY-MM-DD"
          value={startDate}
          onChange={(e) => setStartDate(e.target.value)}
        />
        <input
          type="text"
          placeholder="Ingest end (optional)"
          value={endDate}
          onChange={(e) => setEndDate(e.target.value)}
        />
        <button
          className="btn secondary"
          onClick={() => {
            const body: Record<string, string> = { kind: 'mercury-ingest' };
            if (startDate.trim() !== '') body.startDate = startDate.trim();
            if (endDate.trim() !== '') body.endDate = endDate.trim();
            void api('/admin/replay', { method: 'POST', body: JSON.stringify(body) })
              .then(() => onMsg(`Mercury ingest queued${startDate.trim() !== '' ? ` from ${startDate.trim()}` : ''}`))
              .catch((err: unknown) => onMsg(err instanceof Error ? err.message : 'Failed'));
          }}
        >
          Ingest Mercury credits
        </button>
      </div>
      <div className="row" style={{ marginTop: 8 }}>
        <input type="text" placeholder="Deposit id" value={depositId} onChange={(e) => setDepositId(e.target.value)} />
        <input type="text" placeholder="Amount e.g. 1.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
        <input type="text" placeholder="Posted date YYYY-MM-DD" value={postedDate} onChange={(e) => setPostedDate(e.target.value)} />
        <input type="text" placeholder="Counterparty" value={counterparty} onChange={(e) => setCounterparty(e.target.value)} />
        <button
          className="btn secondary"
          onClick={() => {
            void api('/admin/replay', {
              method: 'POST',
              body: JSON.stringify({
                kind: 'mercury-deposit',
                depositId: depositId.trim(),
                amountCents: cents,
                postedDate: postedDate.trim(),
                counterparty: counterparty.trim() || needle || 'STRIPE',
              }),
            })
              .then(() => onMsg(`Seeded deposit ${depositId.trim()} (${cents}¢)`))
              .catch((err: unknown) => onMsg(err instanceof Error ? err.message : 'Failed'));
          }}
        >
          Seed Mercury deposit
        </button>
        <button
          className="btn"
          onClick={() => {
            void api('/admin/replay', {
              method: 'POST',
              body: JSON.stringify({ kind: 'bank-payout', windowId }),
            })
              .then(() => onMsg(`Bank payout queued for ${windowId}`))
              .catch((err: unknown) => onMsg(err instanceof Error ? err.message : 'Failed'));
          }}
        >
          Queue bank payout
        </button>
      </div>
    </div>
  );
}

/**
 * Deploy settings an operator can change without a deploy.
 *
 * Values are validated server-side with the same parsers the deploy path uses,
 * so a bad entry comes back as a 400 rather than breaking the next invocation.
 * Clearing a field removes the override and reverts to the deployed value —
 * which is why the deployed value is always shown next to the input.
 */
function SettingsEditor({ readOnly }: { readOnly: readonly ReadOnlyRule[] }): ReactNode {
  const { data, error, reload } = useLoad<{ settings: OperatorSetting[] }>(
    () => api('/admin/settings'),
    [],
  );
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  if (error !== '') return <p className="bad">{error}</p>;
  if (data === undefined) return <p className="muted">Loading settings…</p>;

  const valueOf = (s: OperatorSetting): string => edits[s.name] ?? s.value;
  const dirty = Object.keys(edits).length > 0;

  const save = (): void => {
    setBusy(true);
    // Send an explicit '' to clear an override rather than omitting it. The
    // API merges, so omission no longer means "remove" — and relying on it to
    // would make a partial save destructive.
    const entries: Record<string, string> = {};
    for (const s of data.settings) {
      const v = valueOf(s);
      entries[s.name] = v === s.deployed ? '' : v;
    }
    void api('/admin/settings', { method: 'PUT', body: JSON.stringify({ entries }) })
      .then(() => {
        setMsg('Saved — applies on the next event');
        setEdits({});
        reload();
      })
      .catch((err: unknown) => setMsg(err instanceof Error ? err.message : 'Failed'))
      .finally(() => setBusy(false));
  };

  return (
    <div className="panel">
      <table>
        <thead>
          <tr>
            <th>Setting</th>
            <th>Value</th>
            <th>Source</th>
          </tr>
        </thead>
        <tbody>
          {data.settings.map((s) => (
            <tr key={s.name}>
              <td className="mono">{s.name}</td>
              <td>
                <input
                  value={valueOf(s)}
                  aria-label={s.name}
                  onChange={(e) => { setEdits({ ...edits, [s.name]: e.target.value }); }}
                />
              </td>
              <td>
                <span className={`pill ${s.source === 'dashboard' ? 'warn' : 'ok'}`}>{s.source}</span>
                {s.source === 'dashboard' ? (
                  <>
                    {' '}
                    <span className="muted">
                      overriding <span className="mono">{s.deployed === '' ? '(unset)' : s.deployed}</span>
                    </span>
                  </>
                ) : null}
                {edits[s.name] !== undefined && edits[s.name] !== s.value ? (
                  <>
                    {' '}
                    <span className="pill warn">unsaved</span>
                  </>
                ) : null}
              </td>
            </tr>
          ))}
          <tr>
            <td colSpan={3} className="muted">
              Set at deploy time — not editable here.
            </td>
          </tr>
          {readOnly.map((r) => (
            <tr key={r.label}>
              <td>{r.label}</td>
              <td className="mono">{r.value}</td>
              <td>
                <span className="pill">deploy</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>
        <button onClick={save} disabled={busy || !dirty}>
          {busy ? 'Saving…' : 'Save settings'}
        </button>{' '}
        {dirty ? <span className="muted">unsaved changes</span> : null}{' '}
        <span className="muted">{msg}</span>
      </p>
      <p className="muted">
        Clear a field to drop the override and go back to the deployed value.
        <strong> DRY_RUN=false means the next event writes to Sage for real.</strong>
      </p>
    </div>
  );
}

function RulesPage(): ReactNode {
  const { data, error } = useLoad(() => api<Overview>('/admin/overview'), []);
  const [sageKey, setSageKey] = useState('');
  const [windowId, setWindowId] = useState('');
  const [msg, setMsg] = useState('');
  if (error !== '') return <p className="error">{error}</p>;
  if (data === undefined) return <p className="muted">Loading…</p>;
  const targetWindow = windowId.trim() === '' ? data.currentWindow.id : windowId.trim();
  const queue = (kind: string, label: string): void => {
    void api('/admin/replay', {
      method: 'POST',
      body: JSON.stringify({ kind, windowId: targetWindow }),
    })
      .then(() => setMsg(`${label} queued for ${targetWindow}`))
      .catch((err: unknown) => setMsg(err instanceof Error ? err.message : 'Failed'));
  };
  return (
    <>
      <h2>Rules</h2>
      <p className="muted">
        <strong>Value</strong> is what the worker uses right now. Changes take effect on the
        next event — no deploy. A row marked <strong>dashboard</strong> is overriding the value
        the stack was deployed with, which is shown beside it.
      </p>
      <SettingsEditor
        readOnly={[
          { label: 'Monday window batch', value: data.batchScheduleEnabled ? 'enabled' : 'disabled' },
          {
            label: 'Excluded AR customer',
            value: 'cus_IH9PQvVo0O2Gjq (cash-application dummy — included in activity)',
          },
          {
            label: 'Activity accounts',
            value:
              `wallet ${data.tenant.stripeBalanceAccount ?? '10022'} · fees ${data.tenant.feeAccount ?? '67010'}` +
              (data.tenant.balanceContraAccount !== undefined && data.tenant.balanceContraAccount !== ''
                ? ` · contra ${data.tenant.balanceContraAccount}`
                : ' · contra unset (balance control stores residual only)'),
          },
          {
            label: 'Bank cash',
            value:
              data.tenant.bankAccount !== undefined && data.tenant.bankAccount !== ''
                ? `${data.tenant.bankAccount} (Dr on matched payout)`
                : 'unset — match still runs, no 10000 JE',
          },
        ]}
      />
      <div className="panel">
        <strong>Queue activity / balance control</strong>
        <p className="muted">
          Activity posts Cr 11001 / Dr 67010 / Dr 10022 from the itemized report, or from stored
          charges if Reporting data for the window is not ready yet. Bank 10000 lives on{' '}
          <a href="#/payouts">Payout matches</a>. Live DRY_RUN applies — this stack posts for real
          when dry-run is false.
        </p>
        <div className="row">
          <input
            type="text"
            placeholder={`Window e.g. ${data.currentWindow.id}`}
            value={windowId}
            onChange={(e) => setWindowId(e.target.value)}
          />
          <button className="btn" onClick={() => queue('activity', 'Activity')}>
            Queue activity
          </button>
          <button className="btn secondary" onClick={() => queue('balance-control', 'Balance control')}>
            Queue balance control
          </button>
          <button className="btn secondary" onClick={() => queue('request-reports', 'Stripe reports')}>
            Request Stripe reports
          </button>
        </div>
        {msg !== '' && <p className="muted">{msg}</p>}
      </div>
      <div className="panel">
        <strong>Replay Leg B (only if the webhook missed)</strong>
        <p className="muted">
          Posting a Sage AR invoice already queues Stripe — do not click this for a new post.
          Wait ~10s, refresh Stripe Invoices (newest Open; description starts with Sage invoice,
          not the Sage INV- number). Sage Reference fills with in_… after create. Use this
          button only to replay a key that never landed. Clicking it while the webhook is
          still running can race. No email is sent (send_invoice, hosted URL only).
        </p>
        <div className="row">
          <input
            type="text"
            placeholder="Sage invoice key e.g. 66"
            value={sageKey}
            onChange={(e) => setSageKey(e.target.value)}
          />
          <button
            className="btn"
            onClick={() => {
              void api('/admin/replay', {
                method: 'POST',
                body: JSON.stringify({ kind: 'sage-to-stripe', sageInvoiceKey: sageKey.trim() }),
              })
                .then(() => setMsg(`Queued ${sageKey.trim()}`))
                .catch((err: unknown) => setMsg(err instanceof Error ? err.message : 'Failed'));
            }}
          >
            Replay collection
          </button>
        </div>
      </div>
    </>
  );
}

function statusPill(status: string): ReactNode {
  const kind = status === 'posted' || status === 'matched' ? 'ok' : status === 'pending_match' ? 'warn' : 'teal';
  return <span className={`pill ${kind}`}>{status}</span>;
}

function ReconciliationPage(): ReactNode {
  const [windowId, setWindowId] = useState(hashWindow());
  const qs = windowId.trim() === '' ? '' : `?windowId=${encodeURIComponent(windowId.trim())}`;
  const { data, error, reload } = useLoad(() => api<Reconciliation>(`/admin/reconciliation${qs}`), [windowId]);
  const [msg, setMsg] = useState('');
  if (error !== '') return <p className="error">{error}</p>;
  if (data === undefined) return <p className="muted">Loading…</p>;
  const residual = data.balanceControl?.residualCents;
  const queue = (kind: string, label: string): void => {
    void api('/admin/replay', {
      method: 'POST',
      body: JSON.stringify({ kind, windowId: data.windowId }),
    })
      .then(() => setMsg(`${label} queued for ${data.windowId}`))
      .catch((err: unknown) => setMsg(err instanceof Error ? err.message : 'Failed'));
  };
  return (
    <>
      <div className="top">
        <div>
          <h2>Reconciliation</h2>
          <div className="muted">
            {data.window.start} → {data.window.end} · {new Date(data.generatedAt).toLocaleString()}
          </div>
        </div>
        <div className="row">
          <input
            type="text"
            placeholder={`Window e.g. ${data.windowId}`}
            value={windowId}
            onChange={(e) => setWindowId(e.target.value)}
          />
          <button className="btn secondary" onClick={reload}>
            Refresh
          </button>
        </div>
      </div>
      <div className="cards">
        <div className="card">
          <div className="label">GL-AR posted</div>
          <div className="value">{data.ledger.glAr.posted}</div>
          <div className="hint">{data.ledger.glAr.pending} pending · {data.events.invoices} invoices</div>
        </div>
        <div className="card">
          <div className="label">Activity</div>
          <div className="value">{data.ledger.glActivity.posted}</div>
          <div className="hint">{data.ledger.glActivity.pending} pending</div>
        </div>
        <div className="card">
          <div className="label">Bank JE</div>
          <div className="value">{data.ledger.glBank.posted}</div>
          <div className="hint">
            {(data.payoutMatch?.pendingMatch as unknown[] | undefined)?.length ?? 0} pending_match
          </div>
        </div>
        <div className="card">
          <div className="label">Balance residual</div>
          <div className="value">{residual === undefined ? '—' : formatCents(residual)}</div>
          <div className="hint">{data.balanceControl?.reason ?? 'not run'}</div>
        </div>
        <div className="card">
          <div className="label">Leg B cash / Stripe</div>
          <div className="value">
            {data.ledger.sageCash.posted} / {data.ledger.sageStripe.posted}
          </div>
          <div className="hint">SAGE-CASH · SAGE-STRIPE (all windows)</div>
        </div>
        <div className="card">
          <div className="label">SQS / DLQ</div>
          <div className="value">
            {data.queues.queue} / {data.queues.dlq}
          </div>
        </div>
      </div>
      <div className="panel">
        <strong>Ledger by template</strong>
        <table>
          <thead>
            <tr>
              <th>Template</th>
              <th>Posted</th>
              <th>Pending</th>
              <th>Scope</th>
            </tr>
          </thead>
          <tbody>
            {(
              [
                ['GL-AR', data.ledger.glAr, data.windowId],
                ['GL-ACTIVITY', data.ledger.glActivity, data.windowId],
                ['GL-BANK', data.ledger.glBank, data.windowId],
                ['GL-BALANCE', data.ledger.glBalance, data.windowId],
                ['SAGE-ARINV', data.ledger.sageArInvoice, 'all (ar sub-ledger)'],
                ['SAGE-CASH', data.ledger.sageCash, 'all (sage-cash)'],
                ['SAGE-STRIPE', data.ledger.sageStripe, 'all (sage-to-stripe)'],
              ] as const
            ).map(([name, counts, scope]) => (
              <tr key={name}>
                <td className="mono">{name}</td>
                <td>{counts.posted}</td>
                <td>{counts.pending}</td>
                <td className="muted">{scope}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="panel">
        <strong>Exceptions</strong>
        {data.exceptions.length === 0 && data.allExceptions.length === 0 ? (
          <p className="muted">None for this window.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Invoice</th>
                <th>Kind</th>
              </tr>
            </thead>
            <tbody>
              {(data.exceptions.length > 0 ? data.exceptions : data.allExceptions).map((row) => (
                <tr key={row.invoiceId}>
                  <td className="mono">
                    <a href={`#/events/${encodeURIComponent(data.windowId)}/${encodeURIComponent(row.invoiceId)}`}>
                      {row.invoiceId}
                    </a>
                  </td>
                  <td>
                    <span className="pill bad">{row.kind}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="panel">
        <strong>Queue window jobs</strong>
        <div className="row">
          <button className="btn" onClick={() => queue('activity', 'Activity')}>
            Queue activity
          </button>
          <button className="btn secondary" onClick={() => queue('balance-control', 'Balance control')}>
            Queue balance control
          </button>
          <button className="btn secondary" onClick={() => queue('request-reports', 'Stripe reports')}>
            Request Stripe reports
          </button>
          <a href={`#/payouts?window=${encodeURIComponent(data.windowId)}`}>Payout matches →</a>
        </div>
        {msg !== '' && <p className="muted">{msg}</p>}
      </div>
    </>
  );
}

function PayoutMatchesPage(): ReactNode {
  const [windowId, setWindowId] = useState(hashWindow());
  const [msg, setMsg] = useState('');
  const qs = windowId.trim() === '' ? '' : `?windowId=${encodeURIComponent(windowId.trim())}`;
  const { data, error, reload } = useLoad(() => api<PayoutMatches>(`/admin/payout-matches${qs}`), [windowId]);
  if (error !== '') return <p className="error">{error}</p>;
  if (data === undefined) return <p className="muted">Loading…</p>;
  return (
    <>
      <div className="top">
        <div>
          <h2>Payout matches</h2>
          <div className="muted">
            {data.window.start} → {data.window.end} · needle <code>{data.counterpartyNeedle}</code> · ±
            {data.dateSlackDays} days
          </div>
        </div>
        <div className="row">
          <input
            type="text"
            placeholder={`Window e.g. ${data.windowId}`}
            value={windowId}
            onChange={(e) => setWindowId(e.target.value)}
          />
          <button className="btn secondary" onClick={reload}>
            Refresh
          </button>
        </div>
      </div>
      <div className="cards">
        <div className="card">
          <div className="label">Payouts</div>
          <div className="value">{data.payouts.length}</div>
        </div>
        <div className="card">
          <div className="label">Matched</div>
          <div className="value">{data.matched.length}</div>
        </div>
        <div className="card">
          <div className="label">pending_match</div>
          <div className="value">{data.pendingMatch.length}</div>
        </div>
        <div className="card">
          <div className="label">Deposits</div>
          <div className="value">{data.deposits.length}</div>
        </div>
      </div>
      {data.lastRun !== null && (
        <div className="banner">
          Last bank-payout run {data.lastRun.receivedAt?.replace('T', ' ').slice(0, 19) ?? '(no timestamp)'} ·{' '}
          {Array.isArray(data.lastRun.matched) ? data.lastRun.matched.length : 0} matched ·{' '}
          {Array.isArray(data.lastRun.pendingMatch) ? data.lastRun.pendingMatch.length : 0} pending_match
        </div>
      )}
      {msg !== '' && <div className="banner">{msg}</div>}
      <div className="panel">
        <strong>Stripe payouts</strong>
        <table>
          <thead>
            <tr>
              <th>Payout</th>
              <th>Amount</th>
              <th>Arrival</th>
              <th>Status</th>
              <th>Deposit</th>
            </tr>
          </thead>
          <tbody>
            {data.payouts.map((row) => (
              <tr key={row.payoutId}>
                <td className="mono">{row.payoutId}</td>
                <td>{formatCents(row.amountCents)}</td>
                <td className="mono">{row.arrivalDate}</td>
                <td>{statusPill(row.status)}</td>
                <td className="mono">{row.depositId ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {data.payouts.length === 0 && <p className="muted">No payout.paid events in this window.</p>}
      </div>
      <div className="panel">
        <strong>Mercury deposits</strong>
        <table>
          <thead>
            <tr>
              <th>Deposit</th>
              <th>Amount</th>
              <th>Posted</th>
              <th>Counterparty</th>
              <th>Match</th>
            </tr>
          </thead>
          <tbody>
            {data.deposits.map((row) => (
              <tr key={row.depositId}>
                <td className="mono">{row.depositId}</td>
                <td>{formatCents(row.amountCents)}</td>
                <td className="mono">{row.postedDate}</td>
                <td>{row.counterparty}</td>
                <td className="mono">{row.matchedTo ?? (row.used ? 'used' : '—')}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {data.deposits.length === 0 && <p className="muted">No stored Mercury credits. Ingest or seed below.</p>}
      </div>
      <div className="panel">
        <strong>GL-BANK ledger ({data.windowId})</strong>
        <LedgerTable rows={data.ledger} />
      </div>
      <BankPayoutPanel
        windowId={data.windowId}
        windowStart={data.window.start}
        onMsg={setMsg}
        bankAccount={data.bankAccount}
        needle={data.counterpartyNeedle}
      />
    </>
  );
}
