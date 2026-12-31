import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import { OUTCOME_TONE, fmtOpKind, fmtOpOutcome, fmtOpStep, fmtTime, orDash, placeOfOp } from '../lib/format.js';
import { Icon } from '../components/Icons.jsx';
import { Banner, EmptyState } from '../components/Ui.jsx';

export function OperationsPage({ overview, liveBus, navigate }) {
  const [ops, setOps] = useState(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [silent, setSilent] = useState([]);

  const load = useCallback(async () => {
    setError('');
    try {
      const data = await api.get('/api/operations');
      setOps(data.operations || []);
      const nameById = new Map((overview?.servers || []).map((s) => [s.id, s.name]));
      const pveSilent = Object.entries(data.sources?.proxmox || {}).map(([id, why]) => [nameById.get(id) || id, why]);
      setSilent([...pveSilent, ...Object.entries(data.sources?.docker || {})].filter(([, why]) => why));
    } catch (err) {
      setError(err.message);
    }
  }, [overview?.servers]);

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

  const filtered = (ops || []).filter((o) => {
    if (filter === 'all') return true;
    if (filter === 'active') return !o.outcome;
    if (filter === 'attention') return o.outcome === 'needs-attention' || o.outcome === 'failed';
    if (filter === 'system') return Boolean(o.system);
    return o.kind.replace('docker-', '').replace('system-', '') === filter;
  });

  return (
    <div>
      <div className="page-head">
        <div>
          <span className="eyebrow">Activity</span>
          <h1>Operations</h1>
          <p className="lede">History of updates, rollbacks, variable changes, creations, and deletions.</p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn" onClick={load}><Icon.Refresh /> Refresh</button>
        </div>
      </div>

      {error && <Banner tone="bad" title="Could not load operations">{error}</Banner>}

      {silent.map(([where, why]) => <Banner key={where} tone="warn" title={`The operations of ${where} are missing`}>{why}</Banner>)}

      <div className="toolbar">
        <div className="seg wrap-mob" role="group" aria-label="Filter operations">
          {[
            ['all', 'All'],
            ['active', 'Active'],
            ['attention', 'Needs attention'],
            ['update', 'Updates'],
            ['rollback', 'Rollbacks'],
            ['variables', 'Variables'],
            ['create', 'Creates'],
            ['delete', 'Deletes'],
            ['system', 'Debian'],
          ].map(([k, lbl]) => (
            <button key={k} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)}>{lbl}</button>
          ))}
        </div>
      </div>

      {!ops && !error && (
        <div className="skeleton-card"><div className="skel h24" /><div className="skel h44" /></div>
      )}

      {ops && filtered.length === 0 && (
        <EmptyState
          icon={<Icon.Activity />}
          title="No operations found"
          message="Operations will appear here when you create, update, roll back, or edit variables on an app."
        />
      )}

      {ops && filtered.length > 0 && (
        <div className="card-grid">
          {filtered.map((o) => {
            const tone = o.outcome ? (OUTCOME_TONE[o.outcome] || 'info') : 'accent';
            const isDocker = Boolean(o.app);
            const isSystem = Boolean(o.system);
            return (
              <div key={o.id} className="panel">
                <div className="panel-title">
                  <span className="row" style={{ gap: 6 }}>
                    <span className={`kind-badge ${isDocker || isSystem ? '' : 'oci'}`}>{isSystem ? 'Debian' : isDocker ? 'Docker' : 'OCI'}</span>
                    <span className="tag">{fmtOpKind(o.kind)}</span>
                  </span>
                  <span className={`tag ${tone}`}>{o.outcome ? fmtOpOutcome(o.outcome) : `running: ${fmtOpStep(o.kind, o.step)}`}</span>
                </div>
                <h2 style={{ marginBottom: 4, overflowWrap: 'anywhere' }}>
                  <a
                    href={`/operations/${o.id}`}
                    style={{ textDecoration: 'none' }}
                    onClick={(e) => { e.preventDefault(); navigate(`/operations/${o.id}`); }}
                  >
                    {o.name || o.id}
                  </a>
                </h2>
                <dl className="kv-list">
                  <div><dt>Where</dt><dd className="mono small">{placeOfOp(o)}</dd></div>
                  <div><dt>Target</dt><dd className="mono small">{orDash(o.tag)}</dd></div>
                  <div><dt>Started</dt><dd className="small muted">{fmtTime(o.created)}</dd></div>
                  <div><dt>ID</dt><dd className="mono xs muted">{o.id}</dd></div>
                </dl>
                {o.detail && <p className="small muted mt-8">{o.detail}</p>}
                <div className="card-foot">
                  <span className="xs muted">{o.outcome ? 'Finished' : 'In progress'}</span>
                  <button type="button" className="btn sm" onClick={() => navigate(`/operations/${o.id}`)}>
                    View log
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
