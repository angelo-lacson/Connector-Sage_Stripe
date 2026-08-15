import { useEffect, useState, type FormEvent, type ReactNode } from 'react';

import { ApiError, api, clearToken, getToken, setToken } from './api';
import type { EventDetail, EventRow, LedgerRow, Mappings, Overview } from './types';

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
        <a className="soon">Reconciliation · soon</a>
        <a className="soon">Payout matches · soon</a>
        <div className="foot">
          Leg A AR journal + Leg B invoice push.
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
          deferred <code>{data.tenant.deferredRevenueAccount}</code> · location <code>{data.tenant.locationId}</code>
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
          <div className="muted">Stripe invoices stored for Leg A. Replay re-queues the worker.</div>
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

function RulesPage(): ReactNode {
  const { data, error } = useLoad(() => api<Overview>('/admin/overview'), []);
  const [sageKey, setSageKey] = useState('');
  const [msg, setMsg] = useState('');
  if (error !== '') return <p className="error">{error}</p>;
  if (data === undefined) return <p className="muted">Loading…</p>;
  return (
    <>
      <h2>Rules</h2>
      <p className="muted">Read from the live worker environment. Timing / dry-run changes are a deploy, not a dashboard edit.</p>
      <div className="panel">
        <table>
          <tbody>
            <tr>
              <td>Dry run</td>
              <td>
                <span className={`pill ${data.dryRun ? 'warn' : 'ok'}`}>{String(data.dryRun)}</span>
              </td>
            </tr>
            <tr>
              <td>Amount derivation</td>
              <td className="mono">{data.amountDerivation}</td>
            </tr>
            <tr>
              <td>Invoice status rule</td>
              <td className="mono">{data.invoiceStatusRule}</td>
            </tr>
            <tr>
              <td>Demo default item</td>
              <td className="mono">{data.demoDefaultItemCode || '(none — unmapped items fail)'}</td>
            </tr>
            <tr>
              <td>Monday window batch</td>
              <td>{data.batchScheduleEnabled ? 'enabled' : 'disabled'}</td>
            </tr>
            <tr>
              <td>Excluded AR customer</td>
              <td className="mono">cus_IH9PQvVo0O2Gjq (cash-application dummy)</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div className="panel">
        <strong>Queue Leg B (Sage → Stripe)</strong>
        <p className="muted">Posts a hosted Stripe invoice for a posted Sage AR key. Uses live DRY_RUN.</p>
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
            Queue collection
          </button>
        </div>
        {msg !== '' && <p className="muted">{msg}</p>}
      </div>
    </>
  );
}
