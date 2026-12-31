import React, { useEffect, useMemo, useState } from 'react';
import { api, makeOpId } from '../lib/api.js';
import { APP_NAME } from '../lib/brand.js';
import { DASH, fmtOpOutcome, fmtTime } from '../lib/format.js';
import { byHand, canUpdate } from '../lib/hosts.js';
import { activeQueueItems, buildServerEntries, resolveAppColor } from '../lib/servers.js';
import {
  MANUAL_UPDATE_CMD, NUCLEUS_IMAGE, checkAllSummary, isNucleusUpdateRow, selfUpdateRoute,
} from '../lib/version.js';
import { BrandLogo, Icon } from '../components/Icons.jsx';
import { Banner, CopyButton, EmptyState, Spinner } from '../components/Ui.jsx';

export function UpdatesPage({ overview, overviewError, user, version, onRefresh, onVersionUpdated, navigate, onNotify }) {
  const isAdmin = user?.role === 'admin';
  const [picked, setPicked] = useState([]);
  const [checking, setChecking] = useState(false);
  const [queuing, setQueuing] = useState(false);

  const entries = useMemo(() => buildServerEntries(overview), [overview]);
  const [opsById, setOpsById] = useState(() => new Map());
  const [opsLoaded, setOpsLoaded] = useState(false);

  // Identify unavailable/failed sources so we NEVER claim "everything is up to date" falsely.
  const failedSources = useMemo(() => {
    const out = [];
    if (overviewError) out.push({ label: 'Overview', reason: overviewError });
    if (overview?.sources?.proxmox?.error) {
      out.push({ label: overview?.server?.name || 'Proxmox', reason: overview.sources.proxmox.error });
    }
    if (overview?.sources?.host?.error) {
      out.push({ label: `${overview?.server?.name || 'Proxmox'} host helper`, reason: overview.sources.host.error });
    }
    for (const [host, src] of Object.entries(overview?.sources?.docker || {})) {
      if (src?.error) out.push({ label: host, reason: src.error });
    }
    return out;
  }, [overview, overviewError]);

  const { ready, manual } = useMemo(() => {
    const r = [];
    const m = [];
    for (const s of entries) {
      for (const a of s.apps) {
        if (!a.update) continue;
        if (isNucleusUpdateRow(a, version)) continue;
        if (s.kind === 'oci') {
          if (canUpdate(a)) {
            r.push({
              key: `oci/${a.vmid}`,
              kind: 'oci',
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
              detailTo: `/apps/${a.vmid}`,
              reviewTo: `/apps/${a.vmid}/review`,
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
  }, [entries, version]);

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
  const chosenOci = ociReady.filter((it) => picked.includes(it.vmid));

  const togglePick = (vmid) => {
    setPicked((prev) => (prev.includes(vmid) ? prev.filter((id) => id !== vmid) : [...prev, vmid]));
  };

  const checkVersions = async () => {
    setChecking(true);
    try {
      // The apps and Nucleus itself: if one of the two fails, the other still counts.
      const [apps, own] = await Promise.allSettled([api.post('/api/versions/check', {}), api.post('/api/version/check', { program: false })]);
      if (own.status === 'fulfilled') onVersionUpdated?.(own.value);
      const { text, tone } = checkAllSummary(apps, own);
      onNotify?.(text, tone);
      await onRefresh?.();
    } catch (err) {
      onNotify?.(err.message, 'bad');
    } finally {
      setChecking(false);
    }
  };

  const queueSelected = async () => {
    const items = chosenOci.map((a) => ({ id: makeOpId(), vmid: a.vmid, tag: a.to, digest: a.digest }));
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
  const nucleusAvailable = Boolean(version?.available && version?.latest);
  const nucleusFailed = Boolean(version?.error);
  const nucleusUpdateHref = selfUpdateRoute(version);
  const canUpdateNucleus = Boolean(isAdmin && nucleusAvailable && version?.self?.ready && nucleusUpdateHref);
  const showNucleusManual = Boolean(isAdmin && nucleusAvailable && !version?.self?.ready);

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
            <span className="updates-check-hint">Includes {APP_NAME}</span>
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
        {version && (
          <section
            className={`surface panel nucleus-update-panel${nucleusAvailable ? ' available' : nucleusFailed ? ' failed' : ''}`}
            aria-label={`${APP_NAME} version status`}
          >
            <div className="nucleus-update-row">
              <div className="nucleus-update-info">
                <BrandLogo />
                <div className="nucleus-update-copy">
                  <div className="nucleus-update-title">
                    <strong>{APP_NAME}</strong>
                    <span className="tag">This console</span>
                    {nucleusAvailable ? (
                      <span className="pill info">{version.latest} available</span>
                    ) : nucleusFailed ? (
                      <span className="pill warn">Check failed</span>
                    ) : (
                      <span className="tag good">Up to date</span>
                    )}
                  </div>
                  <div className="nucleus-update-meta small muted">
                    {nucleusAvailable ? (
                      <>
                        <span className="mono">{version.current || DASH}</span>
                        {' → '}
                        <strong className="mono" style={{ color: 'var(--accent)' }}>{version.latest}</strong>
                        {version.checkedAt ? ` · Checked ${fmtTime(version.checkedAt)}` : ''}
                      </>
                    ) : nucleusFailed ? (
                      <>
                        <span className="mono">Ver. {version.current || DASH}</span>
                        {` · ${version.error}`}
                      </>
                    ) : (
                      <>
                        <span className="mono">Ver. {version.current || DASH}</span>
                        {version.checkedAt ? ` · Checked ${fmtTime(version.checkedAt)}` : ''}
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
                    <button type="button" className="btn sm primary" onClick={() => navigate(nucleusUpdateHref)}>
                      Update to {version.latest}
                    </button>
                  </>
                ) : showNucleusManual ? (
                  <a className="btn sm primary" href="/settings?tab=about" onClick={go('/settings?tab=about')}>
                    Open About
                  </a>
                ) : nucleusAvailable ? (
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

            {showNucleusManual && (
              <div className="cmd-block mt-12">
                <div className="cmd-block-head">
                  <span>Update {APP_NAME} manually</span>
                  <CopyButton value={MANUAL_UPDATE_CMD} label="Copy" className="cmd-copy-btn" onNotify={onNotify} />
                </div>
                <pre>{MANUAL_UPDATE_CMD}</pre>
                <p className="small muted">First set <code>{`${NUCLEUS_IMAGE}:${version.latest}`}</code> as the image in <code>compose.yaml</code>.</p>
              </div>
            )}
          </section>
        )}

        {overview && ready.length === 0 && manual.length === 0 && failedSources.length === 0 && (
          <EmptyState
            icon={<Icon.Check />}
            title={nucleusAvailable || nucleusFailed ? 'All connected servers are up to date' : 'Everything is up to date'}
            message={
              nucleusAvailable
                ? `No server app updates are available right now. ${APP_NAME} ${version.latest} is available above.`
                : nucleusFailed
                  ? `No server app updates are available right now. ${APP_NAME} itself could not be checked — retry with Check all.`
                  : `No updates are available on any connected server or for ${APP_NAME} right now.`
            }
          />
        )}

        {ready.length === 0 && manual.length === 0 && failedSources.length > 0 && (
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
                          onChange={(e) => setPicked(e.target.checked ? ociReady.map((it) => it.vmid) : [])}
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
                              aria-label={`Select ${it.name}`}
                              checked={picked.includes(it.vmid)}
                              onChange={() => togglePick(it.vmid)}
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
                        <td style={{ fontWeight: 600 }}>{q.name || `CT ${q.vmid}`}</td>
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
              {chosenOci.map((a) => <span key={a.vmid} className="tag mono">{a.name} → {a.to}</span>)}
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
    </div>
  );
}
