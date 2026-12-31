import React, { useMemo } from 'react';
import { DASH } from '../lib/format.js';
import { byHand, canUpdate } from '../lib/hosts.js';
import { buildServerEntries, ociAppPath, ociReviewPath, resolveAppColor, serverBasePath } from '../lib/servers.js';
import { systemPath, systemStatus, systemsForProxmox } from '../lib/systems.js';
import {
  diskLabel,
  dockerContainerStorageBreakdown,
  fmtMeasuredBytes,
  groupDockerStacks,
  ociStorageBreakdown,
  stackStorageBreakdown,
} from '../lib/storage.js';
import { Crumbs, StatusDot } from '../components/StorageUi.jsx';
import { SystemCountText } from '../components/SystemUi.jsx';
import { Icon } from '../components/Icons.jsx';
import { Banner, EmptyState } from '../components/Ui.jsx';

export function AppsPage({ id, overview, overviewError, onRefreshOverview, storage, user, navigate }) {
  const isAdmin = user?.role === 'admin';
  const entry = useMemo(() => buildServerEntries(overview, storage).find((e) => e.id === id) || null, [overview, storage, id]);
  const isOci = entry?.kind === 'oci';
  const fallbackLabel = id.startsWith('proxmox/') ? id.slice(8) : id.replace(/^docker\//, '');

  // Always call hooks unconditionally before any early returns (prevents React error #310).
  const ociSorted = useMemo(
    () => (entry && isOci ? [...entry.apps].sort((a, b) => a.name.localeCompare(b.name)) : []),
    [entry, isOci],
  );
  const debianSystems = useMemo(
    () => (entry && isOci ? systemsForProxmox(overview?.systems, entry.serverId) : []),
    [entry, isOci, overview?.systems],
  );
  const pveRows = useMemo(() => {
    if (!isOci) return [];
    const items = [
      ...ociSorted.map((app) => ({ kind: 'oci', name: app.name, vmid: app.vmid, app })),
      ...debianSystems.map((sys) => ({ kind: 'debian', name: sys.name, vmid: sys.vmid, sys })),
    ];
    return items.sort((a, b) => a.name.localeCompare(b.name) || Number(a.vmid || 0) - Number(b.vmid || 0));
  }, [isOci, ociSorted, debianSystems]);
  const dockerGroups = useMemo(
    () => (entry && !isOci ? groupDockerStacks(entry.apps) : []),
    [entry, isOci],
  );
  // No extra memo needed; resolveAppColor uses the single canonical server/stack map.

  if (!overview && overviewError) {
    return (
      <div>
        <Crumbs items={[{ label: 'Servers', to: '/' }, { label: fallbackLabel }]} navigate={navigate} />
        <Banner tone="bad" title="Could not load server" action={<button type="button" className="btn sm" onClick={onRefreshOverview}>Retry</button>}>
          {overviewError}
        </Banner>
      </div>
    );
  }

  if (!overview) {
    return (
      <div>
        <Crumbs items={[{ label: 'Servers', to: '/' }, { label: fallbackLabel }]} navigate={navigate} />
        <div className="skeleton-card"><div className="skel h24" style={{ width: '40%' }} /><div className="skel h44" /></div>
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

  const basePath = entry.path || serverBasePath(entry.id);
  const title = isOci ? (debianSystems.length ? 'Containers' : 'OCI containers') : 'Docker';
  const go = (to) => (e) => { e.preventDefault(); navigate(to); };

  return (
    <div data-slot={entry.slot} className="v2-enter">
      <Crumbs
        items={[
          { label: 'Servers', to: '/' },
          { label: entry.name, to: basePath },
          { label: title },
        ]}
        navigate={navigate}
      />

      <div className="page-head">
        <div>
          <span className="eyebrow" style={{ color: 'var(--srv)' }}>{entry.name} · {title}</span>
          <h1>{title}</h1>
          <p className="lede">
            {isOci
              ? (debianSystems.length
                ? 'OCI and Debian containers on this server. Select a row to inspect details, updates, and actions.'
                : 'One row per OCI container. Select any app to inspect its disks, backups, variables, and console.')
              : 'One row per Compose stack or standalone container. Select a stack to see its containers and shared disk layout.'}
          </p>
        </div>
        {isOci && isAdmin && (
          <div className="page-actions">
            <button type="button" className="btn sm" onClick={() => navigate(`/adopt?server=${encodeURIComponent(entry.serverId)}`)}><Icon.Adopt /> Import</button>
            <button type="button" className="btn sm primary" onClick={() => navigate(`/new?server=${encodeURIComponent(entry.serverId)}`)}><Icon.Plus /> New app</button>
          </div>
        )}
      </div>

      {entry.error && (
        <Banner tone="warn" title={`${entry.name} is not answering`}>{entry.error}</Banner>
      )}

      {entry.apps.length === 0 && debianSystems.length === 0 ? (
        <EmptyState
          title={isOci ? 'No OCI containers yet' : 'No Docker containers yet'}
          message={isOci ? 'Create a new OCI app from an image or import an existing container.' : 'No containers were reported on this Docker host.'}
          action={isOci && isAdmin && (
            <div className="row" style={{ justifyContent: 'center' }}>
              <button type="button" className="btn primary" onClick={() => navigate(`/new?server=${encodeURIComponent(entry.serverId)}`)}>New app</button>
              <button type="button" className="btn" onClick={() => navigate(`/adopt?server=${encodeURIComponent(entry.serverId)}`)}>Import existing</button>
            </div>
          )}
        />
      ) : (
        <section className="surface panel p3-table-panel">
          <div className="p3-table-scroll">
            {isOci ? (
              <table className="data">
                <thead>
                  <tr>
                    <th>App</th>
                    <th>Status</th>
                    <th>Version</th>
                    <th>Disks</th>
                    <th className="r">Total size</th>
                    <th className="r">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {pveRows.map((row) => {
                    if (row.kind === 'debian') {
                      const s = row.sys;
                      const st = systemStatus(s);
                      const to = systemPath(s.id);
                      const dotTone = st.op ? 'warn' : !st.running ? 'off' : st.broken || (st.error && !st.checked) ? 'bad' : st.restart || st.error ? 'warn' : 'good';
                      const dotText = st.op ? (s.operation.kind === 'system-restart' ? 'Restarting…' : 'Updating…') : !st.running ? 'Stopped' : st.broken ? 'Unfinished' : st.error ? 'Check failed' : 'Running';
                      return (
                        <tr key={s.id} className={!st.running ? 'stopped' : ''}>
                          <td>
                            <a className="row-link" href={to} onClick={go(to)}>
                              <span className="sw" style={{ background: 'var(--other-bar)' }} />
                              {s.name}
                            </a>
                            <span className="pill sys-badge" style={{ marginLeft: 8 }}>Debian</span>
                            {s.vmid != null && <span className="small muted mono" style={{ marginLeft: 8 }}>{s.vmid}</span>}
                          </td>
                          <td>
                            <span className="status-inline">
                              <StatusDot tone={dotTone} />
                              {dotText}
                            </span>
                          </td>
                          <td className="small">
                            <SystemCountText system={s} />
                            {st.hasRestart && <span className="pill warn" style={{ marginLeft: 8 }}>Restart pending</span>}
                          </td>
                          <td className="mono small muted">{DASH}</td>
                          <td className="r mono muted">{DASH}</td>
                          <td className="r">
                            <a className="btn sm ghost" href={to} onClick={go(to)}>Open</a>
                          </td>
                        </tr>
                      );
                    }
                    const o = row.app;
                    const br = ociStorageBreakdown(entry.storage, o.vmid);
                    const diskNames = [...new Set([...(br.systemDisks || []), ...(br.dataDisks || [])])]
                      .map((did) => diskLabel(entry.storage?.disks, did))
                      .filter(Boolean);
                    const to = ociAppPath(entry.serverId, o.vmid);
                    const reviewTo = ociReviewPath(entry.serverId, o.vmid);
                    const stopped = o.status !== 'running';
                    const updatable = canUpdate(o);
                    return (
                      <tr key={`oci-${o.vmid}`} className={stopped ? 'stopped' : ''}>
                        <td>
                          <a className="row-link" href={to} onClick={go(to)}>
                            <span className="sw" style={{ background: resolveAppColor(entry, { kind: 'oci', vmid: o.vmid }, 'var(--srv)') }} />
                            {o.name}
                          </a>
                          <span className="small muted mono" style={{ marginLeft: 8 }}>{o.vmid}</span>
                        </td>
                        <td>
                          <span className="status-inline">
                            <StatusDot tone={stopped ? 'off' : 'good'} />
                            {stopped ? 'Stopped' : 'Running'}
                          </span>
                        </td>
                        <td className="mono small">
                          {o.tag || DASH}
                          {o.update && <> → <strong style={{ color: 'var(--accent)' }}>{o.update.tag}</strong></>}
                        </td>
                        <td className="mono small">
                          {diskNames.length ? diskNames.join(' + ') : DASH}
                        </td>
                        <td className="r mono">
                          {fmtMeasuredBytes(br.totalBytes, br.hasUnknown)}
                        </td>
                        <td className="r">
                          {updatable && isAdmin ? (
                            <button type="button" className="btn sm primary" onClick={() => navigate(reviewTo)}>Update</button>
                          ) : (
                            <a className="btn sm ghost" href={to} onClick={go(to)}>Open</a>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ) : (
              <table className="data">
                <thead>
                  <tr>
                    <th>Stack</th>
                    <th>Containers</th>
                    <th>Status</th>
                    <th>Version</th>
                    <th className="r">Total size</th>
                    <th className="r">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {dockerGroups.map((grp) => {
                    const isStack = grp.isStack;
                    const to = isStack && grp.containers.length > 1
                      ? `${basePath}/stacks/${encodeURIComponent(grp.project)}`
                      : `/docker/${encodeURIComponent(entry.name)}/${encodeURIComponent(grp.containers[0].name)}`;

                    const sizeInfo = isStack
                      ? stackStorageBreakdown(entry.storage, grp.project, entry.apps)
                      : dockerContainerStorageBreakdown(entry.storage, grp.name);
                    const totalBytes = isStack ? sizeInfo.totalBytes : sizeInfo.ownTotalBytes;
                    const hasUnknown = isStack ? sizeInfo.hasUnknown : sizeInfo.hasOwnUnknown;

                    const hasBad = grp.containers.some((c) => c.health === 'unhealthy' || c.operation?.outcome === 'needs-attention');
                    const runningCount = grp.containers.filter((c) => c.status === 'running').length;
                    const statusTone = hasBad ? 'bad' : runningCount === 0 ? 'off' : runningCount < grp.containers.length ? 'warn' : 'good';
                    const statusText = hasBad ? 'Issue' : runningCount === 0 ? 'Stopped' : runningCount < grp.containers.length ? `${runningCount}/${grp.containers.length} up` : 'Running';

                    const updatables = grp.containers.filter((c) => canUpdate(c));
                    const firstUpdatable = updatables[0] || null;
                    const firstManual = grp.containers.find((c) => byHand(c)?.length > 0);
                    const tags = [...new Set(grp.containers.map((c) => c.tag).filter(Boolean))];
                    let versionCell;
                    let versionTitle;
                    if (updatables.length === 1) {
                      const u = updatables[0];
                      versionCell = (
                        <>
                          {grp.containers.length > 1 && <span className="muted" style={{ fontFamily: 'var(--sans)' }}>{u.name} </span>}
                          {u.tag} → <strong style={{ color: 'var(--accent)' }}>{u.update.tag}</strong>
                        </>
                      );
                    } else if (updatables.length > 1) {
                      versionCell = <span className="pill warn">{updatables.length} updates</span>;
                    } else if (firstManual) {
                      versionCell = (
                        <>
                          {grp.containers.length > 1 && <span className="muted" style={{ fontFamily: 'var(--sans)' }}>{firstManual.name} </span>}
                          {firstManual.tag} → <strong style={{ color: 'var(--warn)' }}>{firstManual.update.tag}</strong>
                        </>
                      );
                    } else if (tags.length === 1) {
                      versionCell = tags[0];
                    } else if (tags.length > 1) {
                      versionCell = <span className="muted" style={{ fontFamily: 'var(--sans)' }}>mixed versions</span>;
                      versionTitle = tags.join(', ');
                    } else {
                      versionCell = DASH;
                    }

                    return (
                      <tr key={grp.key} className={runningCount === 0 ? 'stopped' : ''}>
                        <td>
                          <a className="row-link" href={to} onClick={go(to)}>
                            <span className="sw" style={{ background: resolveAppColor(entry, grp.isStack ? { kind: 'docker', project: grp.project, isStack: true } : { kind: 'docker', name: grp.name, project: null }, 'var(--srv)') }} />
                            {grp.name}
                          </a>
                          {!isStack && <span className="pill" style={{ marginLeft: 8 }}>Standalone</span>}
                        </td>
                        <td className="muted">{grp.containers.length}</td>
                        <td>
                          <span className="status-inline">
                            <StatusDot tone={statusTone} />
                            {statusText}
                          </span>
                        </td>
                        <td className="mono small" title={versionTitle}>{versionCell}</td>
                        <td className="r mono">{fmtMeasuredBytes(totalBytes, hasUnknown)}</td>
                        <td className="r">
                          {updatables.length > 1 && isAdmin ? (
                            <button type="button" className="btn sm primary" onClick={() => navigate('/updates')}>
                              {updatables.length} updates
                            </button>
                          ) : firstUpdatable && isAdmin ? (
                            <button
                              type="button"
                              className="btn sm primary"
                              onClick={() => navigate(`/docker/${encodeURIComponent(entry.name)}/${encodeURIComponent(firstUpdatable.name)}/review`)}
                            >
                              Update
                            </button>
                          ) : firstManual ? (
                            <span className="pill warn">Manual</span>
                          ) : (
                            <a className="btn sm ghost" href={to} onClick={go(to)}>Open</a>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
