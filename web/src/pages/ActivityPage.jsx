import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api.js';
import { OUTCOME_TONE, fmtOpKind, fmtOpOutcome, fmtOpStep, fmtTime, orDash, pageOfOp } from '../lib/format.js';
import { buildServerEntries, resolveAppColor, serverBasePath } from '../lib/servers.js';
import { opBelongsToServer } from '../lib/systems.js';
import { Crumbs } from '../components/StorageUi.jsx';
import { Icon } from '../components/Icons.jsx';
import { Banner, EmptyState } from '../components/Ui.jsx';

export function ActivityPage({ id, overview, overviewError, onRefreshOverview, liveBus, navigate }) {
  const [ops, setOps] = useState(null);
  const [error, setError] = useState('');
  const entry = useMemo(() => buildServerEntries(overview).find((e) => e.id === id) || null, [overview, id]);

  const load = useCallback(async () => {
    setError('');
    try {
      const data = await api.get('/api/operations');
      setOps(data.operations || []);
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!liveBus) return undefined;
    return liveBus.subscribe((type, data) => {
      if (type === 'operation' && data?.id) {
        setOps((prev) => {
          if (!prev) return [data];
          const idx = prev.findIndex((o) => o.id === data.id);
          if (idx === -1) return [data, ...prev];
          const copy = prev.slice();
          copy[idx] = { ...copy[idx], ...data };
          return copy;
        });
      } else if (type === 'reconnected') {
        load();
      }
    });
  }, [liveBus, load]);

  const serverOps = useMemo(() => {
    if (!ops || !entry) return [];
    return ops.filter((o) => opBelongsToServer(o, entry));
  }, [ops, entry]);

  const fallbackLabel = id.startsWith('proxmox/') ? id.slice(8) : id.replace(/^docker\//, '');
  const basePath = entry?.path || serverBasePath(id);
  const go = (to) => (e) => { e.preventDefault(); navigate(to); };

  if (!overview && overviewError) {
    return (
      <div>
        <Crumbs items={[{ label: 'Servers', to: '/' }, { label: fallbackLabel }, { label: 'Activity' }]} navigate={navigate} />
        <Banner tone="bad" title="Could not load server" action={<button type="button" className="btn sm" onClick={onRefreshOverview}>Retry</button>}>
          {overviewError}
        </Banner>
      </div>
    );
  }

  if (!overview) {
    return (
      <div>
        <Crumbs items={[{ label: 'Servers', to: '/' }, { label: fallbackLabel }, { label: 'Activity' }]} navigate={navigate} />
        <div className="skeleton-card"><div className="skel h24" /><div className="skel h44" /></div>
      </div>
    );
  }

  if (!entry) {
    return (
      <div>
        <Crumbs items={[{ label: 'Servers', to: '/' }, { label: fallbackLabel }]} navigate={navigate} />
        <EmptyState title="Server not found" message={`There is no connected server matching "${id}".`} action={<button type="button" className="btn primary" onClick={() => navigate('/')}>Back to Servers</button>} />
      </div>
    );
  }

  return (
    <div data-slot={entry.slot} className="v2-enter">
      <Crumbs
        items={[
          { label: 'Servers', to: '/' },
          { label: entry.name, to: basePath },
          { label: 'Activity' },
        ]}
        navigate={navigate}
      />

      <div className="page-head">
        <div>
          <span className="eyebrow" style={{ color: 'var(--srv)' }}>{entry.name} · Activity</span>
          <h1>Activity</h1>
          <p className="lede">
            {ops ? `${serverOps.length} operation${serverOps.length === 1 ? '' : 's'} on ${entry.name}.` : 'Loading activity…'}
          </p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn sm" onClick={load}><Icon.Refresh /> Refresh</button>
          <button type="button" className="btn sm ghost" onClick={() => navigate('/operations')}>All servers</button>
        </div>
      </div>

      {error && <Banner tone="bad" title="Could not load activity">{error}</Banner>}

      <section className="surface panel p3-table-panel">
        <div className="p3-table-scroll">
          {!ops && !error && <div className="skeleton-card"><div className="skel h24" /><div className="skel h44" /></div>}
          {ops && serverOps.length === 0 && (
            <p className="muted" style={{ padding: '20px 4px' }}>No operations recorded on {entry.name} yet.</p>
          )}
          {ops && serverOps.length > 0 && (
            <table className="data">
              <thead>
                <tr>
                  <th>When</th>
                  <th>App</th>
                  <th>Action</th>
                  <th>Target</th>
                  <th>Result</th>
                  <th className="r">Log</th>
                </tr>
              </thead>
              <tbody>
                {serverOps.map((o) => {
                  const tone = o.outcome ? (OUTCOME_TONE[o.outcome] || 'info') : 'info';
                  const appTo = pageOfOp(o);
                  return (
                    <tr key={o.id}>
                      <td className="small muted">{fmtTime(o.created)}</td>
                      <td>
                        {appTo ? (
                          <a className="row-link" href={appTo} onClick={go(appTo)}>
                            <span
                              className="sw"
                              style={{
                                background: o.system
                                  ? 'var(--other-bar)'
                                  : resolveAppColor(
                                    entry,
                                    entry.kind === 'oci'
                                      ? { kind: 'oci', vmid: o.vmid }
                                      : { kind: 'docker', name: o.app?.name || o.name },
                                    'var(--other-bar)',
                                  ),
                              }}
                            />
                            {o.name || o.id}
                          </a>
                        ) : (
                          <span>{o.name || o.id}</span>
                        )}
                        {o.system && <span className="pill sys-badge" style={{ marginLeft: 8 }}>Debian</span>}
                      </td>
                      <td>{fmtOpKind(o.kind)}</td>
                      <td className="mono small">{orDash(o.tag)}</td>
                      <td>
                        <span className={`pill ${tone}`}>
                          {o.outcome ? fmtOpOutcome(o.outcome) : `Running: ${fmtOpStep(o.kind, o.step)}`}
                        </span>
                      </td>
                      <td className="r">
                        <button type="button" className="btn sm ghost" onClick={() => navigate(`/operations/${o.id}`)}>Open</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  );
}
