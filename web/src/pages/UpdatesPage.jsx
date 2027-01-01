import React, { useEffect, useMemo, useState } from 'react';
import { api, makeOpId } from '../lib/api.js';
import { APP_NAME } from '../lib/brand.js';
import { DASH, fmtOpOutcome, fmtTime } from '../lib/format.js';
import { byHand, canUpdate } from '../lib/hosts.js';
import { activeQueueItems, buildServerEntries, ociAppKey, ociAppPath, ociReviewPath, resolveAppColor } from '../lib/servers.js';
import { hasPendingSystemItems, systemPath, systemPlaceLabel, systemStatus } from '../lib/systems.js';
import {
  MANUAL_UPDATE_CMD, NUCLEUS_IMAGE, checkAllSummary, describeNucleusUpdate, updatesEmptyCopy,
} from '../lib/version.js';
import { BrandLogo, Icon } from '../components/Icons.jsx';
import { RestartSystemModal, SystemCountText, SystemStatusPill } from '../components/SystemUi.jsx';
import { Banner, CopyButton, EmptyState, Spinner } from '../components/Ui.jsx';

export function UpdatesPage({ overview, overviewError, user, version, onRefresh, onVersionUpdated, navigate, onNotify }) {
  const isAdmin = user?.role === 'admin';
  const [picked, setPicked] = useState([]);
  const [checking, setChecking] = useState(false);
  const [queuing, setQueuing] = useState(false);
  const [updatingSysId, setUpdatingSysId] = useState(null);
  const [restartTarget, setRestartTarget] = useState(null);
  const [restartingSys, setRestartingSys] = useState(false);
  const [restartError, setRestartError] = useState('');

  const entries = useMemo(() => buildServerEntries(overview), [overview]);
  const systems = useMemo(
    () => (Array.isArray(overview?.systems) ? [...overview.systems].sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''))) : []),
    [overview?.systems],
  );
  const sysHasPending = useMemo(() => hasPendingSystemItems(systems), [systems]);
  const serverNames = useMemo(() => new Map((overview?.servers || []).map((s) => [s.id, s.name])), [overview?.servers]);
  const [opsById, setOpsById] = useState(() => new Map());
  const [opsLoaded, setOpsLoaded] = useState(false);

  // Identify unavailable/failed sources so we NEVER claim "everything is up to date" falsely.
  const failedSources = useMemo(() => {
    const out = [];
    if (overviewError) out.push({ label: 'Overview', reason: overviewError });
    const nameById = new Map((overview?.servers || []).map((s) => [s.id, s.name]));
    for (const [id, pair] of Object.entries(overview?.sources?.proxmox || {})) {
      const srvName = nameById.get(id) || id;
      if (pair?.proxmox?.error) out.push({ label: srvName, reason: pair.proxmox.error });
      if (pair?.host?.error) out.push({ label: `${srvName} host helper`, reason: pair.host.error });
    }
    for (const [host, src] of Object.entries(overview?.sources?.docker || {})) {
      if (src?.error) out.push({ label: host, reason: src.error });
    }
    return out;
  }, [overview, overviewError]);

  const nucleus = useMemo(
    () => describeNucleusUpdate({ version, overview, isAdmin, byHand, canUpdate }),
    [version, overview, isAdmin],
  );

  const { ready, manual } = useMemo(() => {
    const r = [];
    const m = [];
    for (const s of entries) {
      for (const a of s.apps) {
        if (!a.update) continue;
        if (nucleus.hidesRow(a)) continue;
        if (s.kind === 'oci') {
          if (canUpdate(a)) {
            r.push({
              key: ociAppKey(a.server, a.vmid),
              kind: 'oci',
              serverId: a.server,
              server: s.name,
              serverPath: s.path,
              slot: s.slot,
              vmid: a.vmid,
              name: a.name,
              from: a.tag,
              to: a.update.tag,
              digest: a.update.digest,
              serverEntry: s,
              project: null,
              detailTo: ociAppPath(a.server, a.vmid),
              reviewTo: ociReviewPath(a.server, a.vmid),
              app: a,
            });
          }
        } else {
          const reasons = byHand(a);
          if (reasons?.length) {
            m.push({
              key: `docker/${a.host}/${a.name}`,
              kind: 'docker',
              server: s.name,
              serverPath: s.path,
              slot: s.slot,
              host: a.host,
              name: a.name,
              from: a.tag,
              to: a.update.tag,
              reasons,
              serverEntry: s,
              project: a.project ?? null,
              detailTo: `/docker/${encodeURIComponent(a.host)}/${encodeURIComponent(a.name)}`,
              reviewTo: `/docker/${encodeURIComponent(a.host)}/${encodeURIComponent(a.name)}/review`,
            });
          } else if (canUpdate(a)) {
            r.push({
              key: `docker/${a.host}/${a.name}`,
              kind: 'docker',
              server: s.name,
              serverPath: s.path,
              slot: s.slot,
              host: a.host,
              name: a.name,
              from: a.tag,
              to: a.update.tag,
              serverEntry: s,
              project: a.project ?? null,
              detailTo: `/docker/${encodeURIComponent(a.host)}/${encodeURIComponent(a.name)}`,
              reviewTo: `/docker/${encodeURIComponent(a.host)}/${encodeURIComponent(a.name)}/review`,
              app: a,
            });
          }
        }
      }
    }
    return { ready: r, manual: m };
  }, [entries, nucleus]);

  const visibleQueue = useMemo(() => activeQueueItems(overview?.queue), [overview?.queue]);
  const needsQueueDetails = visibleQueue.some((q) => ['rolled-back', 'untouched', 'needs-attention', 'refused'].includes(q.state));
  useEffect(() => {
    if (!needsQueueDetails) return undefined;
    let alive = true;
    api.get('/api/operations')
      .then((res) => {
        if (!alive) return;
        const m = new Map();
        for (const op of res.operations || []) if (op?.id) m.set(op.id, op);
        setOpsById(m);
        setOpsLoaded(true);
      })
      .catch(() => {
        if (alive) setOpsLoaded(true);
      });
    return () => { alive = false; };
  }, [needsQueueDetails, visibleQueue.map((q) => `${q.id}:${q.state}`).join(',')]);
  const ociReady = ready.filter((it) => it.kind === 'oci');
  const chosenOci = ociReady.filter((it) => picked.includes(it.key));
  const manyPve = (overview?.servers || []).length > 1;

  const togglePick = (key) => {
    setPicked((prev) => (prev.includes(key) ? prev.filter((id) => id !== key) : [...prev, key]));
  };

  const checkVersions = async () => {
    setChecking(true);
    try {
      // Apps, Nucleus itself, and Debian systems: if one fails, the others still count.
      const [apps, own, sysRes] = await Promise.allSettled([
        api.post('/api/versions/check', {}),
        api.post('/api/version/check', { program: false }),
        api.post('/api/systems/check', {}),
      ]);
      if (own.status === 'fulfilled') onVersionUpdated?.(own.value);
      const { text, tone } = checkAllSummary(apps, own, sysRes);
      onNotify?.(text, tone);
      await onRefresh?.();
    } catch (err) {
      onNotify?.(err.message, 'bad');
    } finally {
      setChecking(false);
    }
  };

  const startSystemUpdate = async (sys) => {
    if (!isAdmin || updatingSysId || restartingSys) return;
    const opId = makeOpId();
    setUpdatingSysId(sys.id);
    try {
      await api.post(`/api/systems/${encodeURIComponent(sys.id)}/update`, { id: opId });
      await onRefresh?.();
      navigate(`/operations/${opId}`);
    } catch (err) {
      onNotify?.(err.message, 'bad');
      setUpdatingSysId(null);
    }
  };

  const confirmSystemRestart = async (confirm) => {
    if (!isAdmin || !restartTarget || restartingSys) return;
    const opId = makeOpId();
    setRestartingSys(true);
    setRestartError('');
    try {
      await api.post(`/api/systems/${encodeURIComponent(restartTarget.id)}/restart`, { id: opId, confirm });
      setRestartTarget(null);
      await onRefresh?.();
      navigate(`/operations/${opId}`);
    } catch (err) {
      setRestartError(err.message);
      setRestartingSys(false);
    }
  };

  const queueSelected = async () => {
    const items = chosenOci.map((a) => ({ id: makeOpId(), server: a.serverId, vmid: a.vmid, tag: a.to, digest: a.digest }));
    if (!items.length) return;
    setQueuing(true);
    try {
      await api.post('/api/queue', { items });
      setPicked([]);
      onNotify?.(`Queued ${items.length} OCI update(s).`, 'good');
      navigate(`/operations/${items[0].id}`);
    } catch (err) {
      onNotify?.(err.message, 'bad');
    } finally {
      setQueuing(false);
    }
  };

  const go = (to) => (e) => { e.preventDefault(); navigate(to); };
  const emptyCopy = updatesEmptyCopy(nucleus, isAdmin);
  const showNucleusManual = nucleus.action === 'manual';
  const showNucleusBlocked = nucleus.action === 'blocked';
  const showNucleusBusy = nucleus.action === 'busy';
  const canUpdateNucleus = nucleus.action === 'update';

  return (
    <div className="v2-enter">
      <div className="page-head">
        <div>
          <span className="eyebrow">All servers &amp; console</span>
          <h1>Updates</h1>
          <p className="lede">
            Minor and patch updates for your servers and {APP_NAME} itself. Manual updates explain why they cannot run here; major updates are not offered.
          </p>
        </div>
        {isAdmin && (
          <div className="page-actions updates-check-action">
            <button
              type="button"
              className="btn"
              disabled={checking}
              title={`Checks all servers and ${APP_NAME} for updates`}
              aria-label={`Check all servers and ${APP_NAME} for updates`}
              onClick={checkVersions}
            >
              {checking ? <><Spinner size={14} /> Checking…</> : <><Icon.Refresh /> Check all</>}
            </button>
            <span className="updates-check-hint">Includes Debian systems and {APP_NAME}</span>
          </div>
        )}
      </div>

      {!isAdmin && (
        <Banner tone="info" title="Read-only access">
          You are signed in as a viewer. Starting updates requires an administrator account.
        </Banner>
      )}

      {failedSources.map((fs) => (
        <Banner
          key={fs.label}
          tone="warn"
          title={`Could not check ${fs.label}`}
          action={<button type="button" className="btn sm" onClick={onRefresh}>Retry</button>}
        >
          {fs.reason} Updates shown for this source may be missing or out of date.
        </Banner>
      ))}

      <div className="p3-stack">
        <section
          className={`surface panel nucleus-update-panel${nucleus.available ? ' available' : nucleus.status === 'failed' || nucleus.status === 'blocked' ? ' failed' : ''}`}
          aria-label={`${APP_NAME} version status`}
        >
          <div className="nucleus-update-row">
            <div className="nucleus-update-info">
              <BrandLogo />
              <div className="nucleus-update-copy">
                <div className="nucleus-update-title">
                  <strong>{APP_NAME}</strong>
                  <span className="tag">This console</span>
                  {nucleus.available && (
                    <span className="pill info">{nucleus.latest} available</span>
                  )}
                  {nucleus.status === 'blocked' && (
                    <span className="pill warn">Blocked</span>
                  )}
                  {nucleus.status === 'current' && (
                    <span className="tag good">Up to date</span>
                  )}
                  {nucleus.status === 'unchecked' && (
                    <span className="tag">Not checked yet</span>
                  )}
                  {nucleus.error && (
                    <span className="pill warn">Check failed</span>
                  )}
                </div>
                <div className="nucleus-update-meta small muted">
                  {nucleus.available ? (
                    <>
                      <span className="mono">{nucleus.current || DASH}</span>
                      {' → '}
                      <strong className="mono" style={{ color: 'var(--accent)' }}>{nucleus.latest}</strong>
                      {nucleus.checkedAt ? ` · Checked ${fmtTime(nucleus.checkedAt)}` : ''}
                    </>
                  ) : nucleus.status === 'current' ? (
                    <>
                      <span className="mono">Ver. {nucleus.current || DASH}</span>
                      {nucleus.checkedAt ? ` · Checked ${fmtTime(nucleus.checkedAt)}` : ''}
                    </>
                  ) : nucleus.status === 'failed' ? (
                    <>
                      <span className="mono">Ver. {nucleus.current || DASH}</span>
                      {nucleus.checkedAt ? ` · Last checked ${fmtTime(nucleus.checkedAt)}` : ''}
                    </>
                  ) : (
                    <>
                      {nucleus.current ? <span className="mono">Ver. {nucleus.current}</span> : null}
                      {nucleus.current ? ' · ' : ''}
                      {isAdmin
                        ? 'Has not been checked for updates yet. Use Check all to check now.'
                        : 'Has not been checked for updates yet.'}
                    </>
                  )}
                </div>
              </div>
            </div>

            <div className="nucleus-update-actions">
              {canUpdateNucleus ? (
                <>
                  <a className="btn sm ghost" href="/settings?tab=about" onClick={go('/settings?tab=about')}>
                    Release notes
                  </a>
                  <button type="button" className="btn sm primary" onClick={() => navigate(nucleus.updateHref)}>
                    Update to {nucleus.latest}
                  </button>
                </>
              ) : showNucleusManual ? (
                <a className="btn sm primary" href="/settings?tab=about" onClick={go('/settings?tab=about')}>
                  Open About
                </a>
              ) : showNucleusBlocked || showNucleusBusy ? (
                <a className="btn sm ghost" href="/settings?tab=about" onClick={go('/settings?tab=about')}>
                  Release notes
                </a>
              ) : nucleus.available ? (
                <>
                  <span className="small muted">Admin required</span>
                  <a className="btn sm ghost" href="/settings?tab=about" onClick={go('/settings?tab=about')}>
                    Release notes
                  </a>
                </>
              ) : (
                <a className="btn sm ghost" href="/settings?tab=about" onClick={go('/settings?tab=about')}>
                  About &amp; details
                </a>
              )}
            </div>
          </div>

          {nucleus.error && (
            <div className="mt-12">
              <Banner tone="warn" title="Last update check failed">{nucleus.error}</Banner>
            </div>
          )}

          {showNucleusBlocked && nucleus.blockedReasons.length > 0 && (
            <div className="mt-12">
              <Banner tone="warn" title="Automatic update blocked">
                {nucleus.blockedReasons.join(' ')}
              </Banner>
            </div>
          )}

          {showNucleusBusy && (
            <div className="mt-12">
              <Banner tone="info" title="Operation in progress">
                An operation is currently running on this container. Open it in Activity for progress.
              </Banner>
            </div>
          )}

          {showNucleusManual && (
            <div className="cmd-block mt-12">
              <div className="cmd-block-head">
                <span>Update {APP_NAME} manually</span>
                <CopyButton value={MANUAL_UPDATE_CMD} label="Copy" className="cmd-copy-btn" onNotify={onNotify} />
              </div>
              <pre>{MANUAL_UPDATE_CMD}</pre>
              <p className="small muted">First set <code>{`${NUCLEUS_IMAGE}:${nucleus.latest}`}</code> as the image in <code>compose.yaml</code>.</p>
            </div>
          )}
        </section>

        {overview && ready.length === 0 && manual.length === 0 && !sysHasPending && failedSources.length === 0 && (
          <EmptyState
            icon={<Icon.Check />}
            title={emptyCopy.title}
            message={emptyCopy.message}
          />
        )}

        {ready.length === 0 && manual.length === 0 && !sysHasPending && failedSources.length > 0 && (
          <EmptyState
            icon={<Icon.Warn />}
            title="Could not confirm all servers are up to date"
            message="One or more sources did not answer. Retry once they are back online."
            action={<button type="button" className="btn primary" onClick={onRefresh}>Retry</button>}
          />
        )}

        {ready.length > 0 && (
          <section className="surface panel p3-table-panel">
            <div className="panel-head" style={{ padding: '10px 0 2px' }}>
              <h2>Ready to update</h2>
              <span className="pill warn">{ready.length} available</span>
            </div>
            <div className="p3-table-scroll">
              <table className="data">
                <thead>
                  <tr>
                    {isAdmin && ociReady.length > 0 && (
                      <th className="chk">
                        <input
                          type="checkbox"
                          aria-label="Select all OCI updates"
                          checked={ociReady.length > 0 && chosenOci.length === ociReady.length}
                          onChange={(e) => setPicked(e.target.checked ? ociReady.map((it) => it.key) : [])}
                        />
                      </th>
                    )}
                    <th>App</th>
                    <th>Server</th>
                    <th>Version</th>
                    <th className="r">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {ready.map((it) => (
                    <tr key={it.key} data-slot={it.slot}>
                      {isAdmin && ociReady.length > 0 && (
                        <td className="chk">
                          {it.kind === 'oci' ? (
                            <input
                              type="checkbox"
                              aria-label={`Select ${it.name}${manyPve ? ` on ${it.server}` : ''}`}
                              checked={picked.includes(it.key)}
                              onChange={() => togglePick(it.key)}
                            />
                          ) : null}
                        </td>
                      )}
                      <td>
                        <a className="row-link" href={it.detailTo} onClick={go(it.detailTo)}>
                          <span
                            className="sw"
                            style={{
                              background: resolveAppColor(
                                it.serverEntry,
                                it.kind === 'oci'
                                  ? { kind: 'oci', vmid: it.vmid }
                                  : { kind: 'docker', name: it.name, project: it.project },
                                'var(--other-bar)',
                              ),
                            }}
                          />
                          {it.name}
                        </a>
                        <span className="pill" style={{ marginLeft: 8 }}>{it.kind === 'oci' ? 'OCI' : 'Docker'}</span>
                      </td>
                      <td>
                        <a
                          href={it.serverPath}
                          onClick={go(it.serverPath)}
                          style={{ color: 'var(--srv)', fontWeight: 600, textDecoration: 'none' }}
                        >
                          {it.server}
                        </a>
                      </td>
                      <td className="mono small">
                        {it.from || DASH} → <strong style={{ color: 'var(--accent)' }}>{it.to}</strong>
                      </td>
                      <td className="r">
                        {isAdmin ? (
                          <button type="button" className="btn sm primary" onClick={() => navigate(it.reviewTo)}>
                            Review &amp; update
                          </button>
                        ) : (
                          <a className="btn sm ghost" href={it.detailTo} onClick={go(it.detailTo)}>Open</a>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {manual.length > 0 && (
          <section className="surface panel p3-table-panel">
            <div className="panel-head" style={{ padding: '10px 0 2px' }}>
              <h2>Manual updates</h2>
              <span className="pill">{manual.length}</span>
            </div>
            <div className="p3-table-scroll">
              <table className="data">
                <thead>
                  <tr>
                    <th>App</th>
                    <th>Server</th>
                    <th>Version</th>
                    <th>Why manual</th>
                    <th className="r">Details</th>
                  </tr>
                </thead>
                <tbody>
                  {manual.map((it) => (
                    <tr key={it.key} data-slot={it.slot}>
                      <td>
                        <a className="row-link" href={it.detailTo} onClick={go(it.detailTo)}>
                          <span
                            className="sw"
                            style={{
                              background: resolveAppColor(
                                it.serverEntry,
                                it.kind === 'oci'
                                  ? { kind: 'oci', vmid: it.vmid }
                                  : { kind: 'docker', name: it.name, project: it.project },
                                'var(--other-bar)',
                              ),
                            }}
                          />
                          {it.name}
                        </a>
                      </td>
                      <td>
                        <a
                          href={it.serverPath}
                          onClick={go(it.serverPath)}
                          style={{ color: 'var(--srv)', fontWeight: 600, textDecoration: 'none' }}
                        >
                          {it.server}
                        </a>
                      </td>
                      <td className="mono small">
                        {it.from || DASH} → <strong style={{ color: 'var(--warn)' }}>{it.to}</strong>
                      </td>
                      <td className="small muted">{it.reasons.join(' ')}</td>
                      <td className="r">
                        <a className="btn sm ghost" href={it.detailTo} onClick={go(it.detailTo)}>Open</a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {systems.length > 0 && (
          <section className="surface panel p3-table-panel" aria-label="Debian systems">
            <div className="panel-head" style={{ padding: '10px 0 2px' }}>
              <h2>Debian systems</h2>
              <span className="pill">{systems.length}</span>
            </div>
            <div className="p3-table-scroll">
              <table className="data">
                <thead>
                  <tr>
                    <th>System</th>
                    <th>Where</th>
                    <th>Updates</th>
                    <th>Status</th>
                    <th className="r">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {systems.map((sys) => {
                    const st = systemStatus(sys);
                    const to = systemPath(sys.id);
                    const busyRow = updatingSysId === sys.id || (restartingSys && restartTarget?.id === sys.id);
                    return (
                      <tr key={sys.id} className={!st.running ? 'stopped' : ''}>
                        <td>
                          <a className="row-link" href={to} onClick={go(to)}>
                            <span className="sw" style={{ background: 'var(--other-bar)' }} />
                            {sys.name}
                          </a>
                          <span className="pill sys-badge" style={{ marginLeft: 8 }}>{sys.host ? 'Host' : 'Debian'}</span>
                        </td>
                        <td className="small muted">
                          {systemPlaceLabel(sys, serverNames.get(sys.server) || sys.server)}
                        </td>
                        <td className="small">
                          <SystemCountText system={sys} />
                          {st.error && <div className="xs muted mt-4">{st.error}</div>}
                        </td>
                        <td>
                          <SystemStatusPill system={sys} />
                        </td>
                        <td className="r">
                          <div className="row" style={{ gap: 6, justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                            {isAdmin && st.canRestart && (
                              <button
                                type="button"
                                className="btn sm warn"
                                disabled={busyRow || Boolean(updatingSysId) || restartingSys}
                                onClick={() => { setRestartError(''); setRestartTarget(sys); }}
                              >
                                Restart
                              </button>
                            )}
                            {isAdmin && st.canUpdate ? (
                              <button
                                type="button"
                                className="btn sm primary"
                                disabled={busyRow || Boolean(updatingSysId) || restartingSys}
                                onClick={() => startSystemUpdate(sys)}
                              >
                                {updatingSysId === sys.id ? <><Spinner size={13} /> Starting…</> : 'Update'}
                              </button>
                            ) : (
                              <a className="btn sm ghost" href={to} onClick={go(to)}>
                                {st.op && sys.operation?.id ? 'Log' : 'Open'}
                              </a>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {visibleQueue.length > 0 && (
          <section className="surface panel">
            <div className="panel-head"><h2>Update queue</h2></div>
            <div className="p3-table-scroll">
              <table className="data">
                <thead><tr><th>App</th><th>Target</th><th>State</th><th>Reason</th><th className="r">Log</th></tr></thead>
                <tbody>
                  {visibleQueue.map((q) => {
                    const op = opsById.get(q.id);
                    const tone = ['needs-attention', 'refused', 'rolled-back', 'untouched'].includes(q.state)
                      ? 'bad'
                      : q.state === 'running'
                        ? 'info'
                        : 'warn';
                    const reason = q.state === 'refused'
                      ? (q.error || 'Refused by host.')
                      : q.state === 'skipped'
                        ? (q.error || q.detail || 'Skipped after an earlier failure.')
                        : (q.detail || op?.detail || q.error || DASH);
                    const label = fmtOpOutcome(q.state) || q.state;
                    const canOpenLog = q.state !== 'skipped' && (q.state !== 'refused' || !opsLoaded || Boolean(op));
                    return (
                      <tr key={q.id}>
                        <td style={{ fontWeight: 600 }}>{q.name || `CT ${q.vmid}`}{manyPve && q.server && <span className="muted"> · {(overview?.servers || []).find((s) => s.id === q.server)?.name || q.server}</span>}</td>
                        <td className="mono small">{q.tag || DASH}</td>
                        <td><span className={`pill ${tone}`}>{label}</span></td>
                        <td className="small muted">{reason}</td>
                        <td className="r">
                          {canOpenLog ? (
                            <button type="button" className="btn sm ghost" onClick={() => navigate(`/operations/${q.id}`)}>Open</button>
                          ) : (
                            <span className="muted small">{DASH}</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </div>

      {isAdmin && chosenOci.length > 0 && (
        <div className="queue-bar" role="region" aria-label="OCI update queue selection">
          <div className="queue-bar-left">
            <strong>{chosenOci.length} OCI selected</strong>
            <div className="queue-chips">
              {chosenOci.map((a) => <span key={a.key} className="tag mono">{manyPve ? `${a.server} / ` : ''}{a.name} → {a.to}</span>)}
            </div>
          </div>
          <div className="row">
            <button type="button" className="btn sm ghost" onClick={() => setPicked([])}>Clear</button>
            <button type="button" className="btn sm primary" disabled={queuing} onClick={queueSelected}>
              {queuing ? <><Spinner size={13} /> Queuing…</> : 'Queue updates'}
            </button>
          </div>
        </div>
      )}
      <RestartSystemModal
        open={Boolean(restartTarget)}
        system={restartTarget}
        version={version}
        busy={restartingSys}
        error={restartError}
        onClose={() => { if (!restartingSys) setRestartTarget(null); }}
        onConfirm={confirmSystemRestart}
      />
    </div>
  );
}
