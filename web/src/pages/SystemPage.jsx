import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api, makeOpId } from '../lib/api.js';
import { DASH, fmtTime, orDash } from '../lib/format.js';
import { serverBasePath } from '../lib/servers.js';
import { systemPlaceLabel, systemStatus } from '../lib/systems.js';
import { Icon } from '../components/Icons.jsx';
import { Crumbs, StatusDot } from '../components/StorageUi.jsx';
import { RestartSystemModal, SystemCountText, SystemRestartBanner, SystemStatusPill } from '../components/SystemUi.jsx';
import { Banner, EmptyState, Spinner } from '../components/Ui.jsx';

export function SystemPage({ systemId, overview, version, user, navigate, onNotify, onRefreshOverview }) {
  const isAdmin = user?.role === 'admin';
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [restartOpen, setRestartOpen] = useState(false);
  const [restartError, setRestartError] = useState('');

  const load = useCallback(async ({ quiet = false } = {}) => {
    if (!quiet) {
      setLoading(true);
      setError('');
    }
    try {
      const data = await api.get(`/api/systems/${encodeURIComponent(systemId)}`);
      setDetail(data);
      setError('');
    } catch (err) {
      if (!quiet) setError(err.message);
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [systemId]);

  useEffect(() => { load(); }, [load]);

  const live = useMemo(
    () => (overview?.systems || []).find((s) => s.id === systemId) || null,
    [overview?.systems, systemId],
  );

  // Merge live overview status fields over fetched detail while keeping fetched package list.
  const sys = useMemo(() => {
    if (!detail && !live) return null;
    if (!detail) return live;
    if (!live) return detail;
    return { ...detail, ...live, updates: detail.updates };
  }, [detail, live]);

  // Re-fetch package list when a check or operation finishes on this system.
  const liveMarker = `${live?.checkedAt || ''}|${live?.waiting ?? ''}|${live?.operation?.id || ''}|${live?.operation?.outcome || ''}|${Boolean(live?.restart)}`;
  useEffect(() => {
    if (!detail) return;
    load({ quiet: true });
  }, [liveMarker]); // eslint-disable-line react-hooks/exhaustive-deps

  const serverName = useMemo(() => {
    if (!sys || sys.host) return sys?.host || null;
    return (overview?.servers || []).find((s) => s.id === sys.server)?.name || sys.server;
  }, [sys, overview?.servers]);

  const crumbs = useMemo(() => {
    const base = [{ label: 'Servers', to: '/' }];
    if (!sys) return [...base, { label: systemId }];
    if (sys.host) {
      return [
        ...base,
        { label: sys.name, to: serverBasePath('docker', sys.host) },
        { label: 'Debian updates' },
      ];
    }
    const pvePath = serverBasePath('proxmox', sys.server);
    return [
      ...base,
      { label: serverName || sys.server, to: pvePath },
      { label: 'Containers', to: `${pvePath}/apps` },
      { label: sys.name },
    ];
  }, [sys, serverName, systemId]);

  const st = systemStatus(sys);
  const busy = checking || updating || restarting;
  const updates = Array.isArray(detail?.updates) ? detail.updates : [];

  const checkNow = async () => {
    if (!isAdmin || busy || !st.canCheck) return;
    setChecking(true);
    try {
      await api.post('/api/systems/check', { system: systemId });
      onNotify?.(`Checked ${sys?.name || systemId}.`, 'good');
      await Promise.all([load({ quiet: true }), onRefreshOverview?.()]);
    } catch (err) {
      onNotify?.(err.message, 'bad');
    } finally {
      setChecking(false);
    }
  };

  const startUpdate = async () => {
    if (!isAdmin || busy || !st.canUpdate) return;
    const opId = makeOpId();
    setUpdating(true);
    try {
      await api.post(`/api/systems/${encodeURIComponent(systemId)}/update`, { id: opId });
      await onRefreshOverview?.();
      navigate(`/operations/${opId}`);
    } catch (err) {
      onNotify?.(err.message, 'bad');
      setUpdating(false);
    }
  };

  const confirmRestart = async (confirm) => {
    if (!isAdmin || restarting) return;
    const opId = makeOpId();
    setRestarting(true);
    setRestartError('');
    try {
      await api.post(`/api/systems/${encodeURIComponent(systemId)}/restart`, { id: opId, confirm });
      setRestartOpen(false);
      await onRefreshOverview?.();
      navigate(`/operations/${opId}`);
    } catch (err) {
      setRestartError(err.message);
      setRestarting(false);
    }
  };

  if (loading && !sys) {
    return (
      <div className="v2-enter">
        <Crumbs items={crumbs} navigate={navigate} />
        <div className="skeleton-card"><div className="skel h24" style={{ width: '40%' }} /><div className="skel h44" /></div>
      </div>
    );
  }

  if (error && !sys) {
    return (
      <div className="v2-enter">
        <Crumbs items={crumbs} navigate={navigate} />
        <Banner tone="bad" title="Could not load Debian system" action={<button type="button" className="btn sm" onClick={() => load()}>Retry</button>}>
          {error}
        </Banner>
      </div>
    );
  }

  const slot = sys?.host ? undefined : 0;

  return (
    <div className="v2-enter" data-slot={slot}>
      <Crumbs items={crumbs} navigate={navigate} />

      <div className="page-head">
        <div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginBottom: 4 }}>
            <span className="eyebrow" style={{ margin: 0 }}>{systemPlaceLabel(sys, serverName)}</span>
            <span className="pill sys-badge">Debian</span>
            <SystemStatusPill system={sys} />
          </div>
          <h1>{sys.name}</h1>
          <p className="lede">
            {orDash(sys.os)} · Last checked {sys.checkedAt ? fmtTime(sys.checkedAt) : 'never'}
          </p>
        </div>

        {isAdmin && (
          <div className="page-actions">
            <button
              type="button"
              className="btn"
              disabled={busy || !st.canCheck}
              onClick={checkNow}
            >
              {checking ? <><Spinner size={14} /> Checking…</> : <><Icon.Refresh /> Check now</>}
            </button>
            {st.kept.length > 0 && (
          <Banner tone="info">
            Debian did not install these because that would remove other packages: <span className="mono">{st.kept.join(', ')}</span>
          </Banner>
        )}

        {sys.restart && (
              <button
                type="button"
                className="btn warn"
                disabled={busy || !st.canRestart}
                onClick={() => { setRestartError(''); setRestartOpen(true); }}
              >
                Restart
              </button>
            )}
            <button
              type="button"
              className="btn primary"
              disabled={busy || !st.canUpdate}
              onClick={startUpdate}
            >
              {updating ? <><Spinner size={14} /> Starting…</> : 'Update'}
            </button>
          </div>
        )}
      </div>

      {!isAdmin && (
        <Banner tone="info" title="Read-only access">
          You are signed in as a viewer. Checking, updating, and restarting systems require an administrator account.
        </Banner>
      )}

      <div className="p3-stack">
        {st.op && sys.operation?.id && (
          <Banner
            tone="info"
            title={sys.operation.kind === 'system-restart' ? 'Restart in progress' : 'Update in progress'}
            action={(
              <button type="button" className="btn sm" onClick={() => navigate(`/operations/${sys.operation.id}`)}>
                View live output
              </button>
            )}
          >
            {sys.name} is busy right now. Actions stay disabled until this operation ends.
          </Banner>
        )}

        {!st.running && (
          <Banner tone="info" title={`${sys.name} is stopped`}>
            Turn it on to check for updates, install packages, or restart it.
          </Banner>
        )}

        {st.broken && (
          <Banner tone="bad" title="An update was left halfway">
            An earlier package installation did not finish. Click Update to complete it.
          </Banner>
        )}

        {st.error && (
          <Banner tone={st.checked ? 'warn' : 'bad'} title="Last package check failed">
            {st.error}
            {sys.triedAt ? ` (Tried ${fmtTime(sys.triedAt)}.)` : ''}
            {sys.checkedAt ? ' The list below comes from the last successful check.' : ''}
          </Banner>
        )}

        {st.kept.length > 0 && (
          <Banner tone="info">
            Debian did not install these because that would remove other packages: <span className="mono">{st.kept.join(', ')}</span>
          </Banner>
        )}

        {sys.restart && (
          <SystemRestartBanner
            system={sys}
            version={version}
            isAdmin={isAdmin}
            busy={busy}
            onRestart={() => { setRestartError(''); setRestartOpen(true); }}
          />
        )}

        <div className="p3-facts">
          <div className="p3-fact">
            <span>Status</span>
            <b className="sys-fact-inline">
              <StatusDot tone={st.op ? 'warn' : !st.running ? 'off' : st.broken || (st.error && !st.checked) ? 'bad' : st.restart || st.error ? 'warn' : 'good'} />
              {!st.running ? 'Stopped' : st.op ? (sys.operation.kind === 'system-restart' ? 'Restarting' : 'Updating') : st.broken ? 'Unfinished' : 'Running'}
            </b>
          </div>
          <div className="p3-fact">
            <span>Updates</span>
            <b>{st.checked || st.waiting > 0 ? st.waiting : DASH}</b>
          </div>
          <div className="p3-fact">
            <span>Security</span>
            <b className={st.security > 0 ? 'sys-sec' : undefined}>
              {st.checked || st.waiting > 0 ? st.security : DASH}
            </b>
          </div>
          <div className="p3-fact">
            <span>Last checked</span>
            <b className="sys-fact-time">{sys.checkedAt ? fmtTime(sys.checkedAt) : 'Not checked yet'}</b>
          </div>
        </div>

        {updates.length > 0 ? (
          <section className="surface panel p3-table-panel">
            <div className="panel-head" style={{ padding: '10px 0 2px' }}>
              <h2>Pending packages</h2>
              <SystemCountText system={sys} />
            </div>
            <div className="p3-table-scroll">
              <table className="data compact sys-pkg-table">
                <thead>
                  <tr>
                    <th>Package</th>
                    <th>Version</th>
                    <th className="r">Type</th>
                  </tr>
                </thead>
                <tbody>
                  {updates.map((pkg) => (
                    <tr key={`${pkg.name}-${pkg.to}`}>
                      <td className="mono" style={{ fontWeight: 600 }}>{pkg.name}</td>
                      <td className="mono small">
                        <span className="muted">{pkg.from || 'new'}</span>
                        {' → '}
                        <strong className={pkg.security ? 'sys-sec' : undefined}>{pkg.to}</strong>
                      </td>
                      <td className="r">
                        {pkg.security ? (
                          <span className="pill bad">Security</span>
                        ) : (
                          <span className="pill">Update</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ) : st.broken ? (
          <EmptyState
            icon={<Icon.Warn />}
            title="Unfinished update"
            message={isAdmin
              ? 'No new packages are waiting, but an earlier update stopped halfway. Click Update to finish it.'
              : 'No new packages are waiting, but an earlier update stopped halfway.'}
          />
        ) : !st.checked ? (
          <EmptyState
            icon={<Icon.Info />}
            title={st.error ? 'Could not read package list' : 'Not checked yet'}
            message={st.error
              ? 'The last check failed before returning a package list. Fix the error above and try again.'
              : isAdmin
                ? 'Package updates have not been read yet. Use Check now to read them.'
                : 'Package updates have not been read yet.'}
          />
        ) : st.kept.length > 0 ? (
          <EmptyState
            icon={<Icon.Info />}
            title={`${st.kept.length} not installed`}
            message={`No other package updates are waiting on ${sys.name}. Last checked ${fmtTime(sys.checkedAt)}.`}
          />
        ) : (
          <EmptyState
            icon={<Icon.Check />}
            title="Up to date"
            message={`No Debian package updates are waiting on ${sys.name}. Last checked ${fmtTime(sys.checkedAt)}.`}
          />
        )}
      </div>

      <RestartSystemModal
        open={restartOpen}
        system={sys}
        version={version}
        busy={restarting}
        error={restartError}
        onClose={() => { if (!restarting) setRestartOpen(false); }}
        onConfirm={confirmRestart}
      />
    </div>
  );
}
