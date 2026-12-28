import React, { useEffect, useMemo } from 'react';
import { DASH, fmtBytes, fmtCpu, isNum } from '../lib/format.js';
import { byHand, canUpdate } from '../lib/hosts.js';
import { barSegmentSeparators, buildServerEntries, resolveAppColor, serverBasePath, stackItemColorMap } from '../lib/servers.js';
import { fmtMeasuredBytes, stackStorageBreakdown } from '../lib/storage.js';
import { Crumbs, StatusDot } from '../components/StorageUi.jsx';
import { Banner, EmptyState } from '../components/Ui.jsx';

export function StackPage({ id, project, overview, overviewError, onRefreshOverview, storage, user, navigate }) {
  const isAdmin = user?.role === 'admin';
  const entry = useMemo(() => buildServerEntries(overview, storage).find((e) => e.id === id) || null, [overview, storage, id]);

  const breakdown = useMemo(() => {
    if (!entry || entry.kind !== 'docker') return null;
    return stackStorageBreakdown(entry.storage, project, entry.apps);
  }, [entry, project]);

  // Stack hero swatch matches Storage & Apps; inner items use a stable name-sorted per-stack color map.
  // Colliding adjacent bar segments keep the app's exact color and receive a separator outline.
  const stackColor = useMemo(
    () => resolveAppColor(entry, { kind: 'docker', project, isStack: true }, 'var(--srv)'),
    [entry, project],
  );
  const colorMap = useMemo(() => {
    if (!breakdown) return new Map();
    const largeSolo = (breakdown.topSegments || [])
      .filter((s) => s.kind === 'large-data')
      .map((s) => ({ source: s.label }));
    return stackItemColorMap(breakdown.members, breakdown.sharedFolders, breakdown.sharedImages, largeSolo);
  }, [breakdown]);
  const topBarSeps = useMemo(
    () => barSegmentSeparators(breakdown?.topSegments || [], colorMap),
    [breakdown, colorMap],
  );
  const zoomBarSeps = useMemo(
    () => barSegmentSeparators(breakdown?.zoomSegments || [], colorMap),
    [breakdown, colorMap],
  );
  const colorOf = (key, kind) => {
    if (kind === 'containers') return 'var(--c-containers)';
    if (key.startsWith('c:')) {
      return resolveAppColor(entry, { kind: 'docker', project, name: key.slice(2) }, 'var(--c-containers)');
    }
    return colorMap.get(key) || 'var(--c-containers)';
  };

  const fallbackLabel = id.replace(/^docker\//, '');
  const basePath = entry?.path || serverBasePath(id);
  const singleMember = breakdown?.members.length === 1 ? breakdown.members[0] : null;
  const singleTarget = singleMember && entry
    ? `/docker/${encodeURIComponent(entry.name)}/${encodeURIComponent(singleMember.name)}`
    : null;

  useEffect(() => {
    if (singleTarget) navigate(singleTarget, { replace: true });
  }, [singleTarget, navigate]);

  if (singleTarget) return null;

  if (!overview && overviewError) {
    return (
      <div>
        <Crumbs items={[{ label: 'Servers', to: '/' }, { label: fallbackLabel }, { label: project }]} navigate={navigate} />
        <Banner tone="bad" title="Could not load server" action={<button type="button" className="btn sm" onClick={onRefreshOverview}>Retry</button>}>
          {overviewError}
        </Banner>
      </div>
    );
  }

  if (!overview) {
    return (
      <div>
        <Crumbs items={[{ label: 'Servers', to: '/' }, { label: fallbackLabel }, { label: project }]} navigate={navigate} />
        <div className="skeleton-card"><div className="skel h24" style={{ width: '40%' }} /><div className="skel h44" /></div>
      </div>
    );
  }

  if (!entry || !breakdown || !breakdown.members.length) {
    return (
      <div>
        <Crumbs
          items={[
            { label: 'Servers', to: '/' },
            { label: entry?.name || fallbackLabel, to: entry ? basePath : '/' },
            { label: 'Docker', to: entry ? `${basePath}/apps` : '/' },
            { label: project },
          ]}
          navigate={navigate}
        />
        <EmptyState
          title="Stack not found"
          message={`No Compose stack named "${project}" was found on ${entry?.name || fallbackLabel}.`}
          action={<button type="button" className="btn primary" onClick={() => navigate(entry ? `${basePath}/apps` : '/')}>Back to Docker</button>}
        />
      </div>
    );
  }

  const go = (to) => (e) => { e.preventDefault(); navigate(to); };
  const hasBad = breakdown.members.some((c) => c.health === 'unhealthy' || c.operation?.outcome === 'needs-attention');
  const runningCount = breakdown.members.filter((c) => c.status === 'running').length;
  const statusTone = hasBad ? 'bad' : runningCount === 0 ? 'off' : runningCount < breakdown.members.length ? 'warn' : 'good';
  const statusText = hasBad ? 'Issue' : runningCount === 0 ? 'Stopped' : runningCount < breakdown.members.length ? `${runningCount}/${breakdown.members.length} up` : 'Running';
  const updatables = breakdown.members.filter((c) => canUpdate(c));
  const singleUpdate = updatables.length === 1 ? updatables[0] : null;
  const distinctTargets = new Set(updatables.map((c) => `${c.tag}->${c.update?.tag}`));
  const manual = breakdown.members.find((c) => byHand(c)?.length > 0);
  const topTotal = breakdown.topSegments.reduce((s, x) => s + x.bytes, 0);

  return (
    <div data-slot={entry.slot} className="v2-enter">
      <Crumbs
        items={[
          { label: 'Servers', to: '/' },
          { label: entry.name, to: basePath },
          { label: 'Docker', to: `${basePath}/apps` },
          { label: project },
        ]}
        navigate={navigate}
      />

      <div className="page-head">
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <span className="sw" style={{ width: 16, height: 16, borderRadius: 5, background: stackColor }} />
            <h1>{project}</h1>
            <span className="status-inline"><StatusDot tone={statusTone} />{statusText}</span>
          </div>
          <p className="lede">
            {breakdown.members.length} container{breakdown.members.length === 1 ? '' : 's'} ·{' '}
            <strong>{fmtMeasuredBytes(breakdown.totalBytes, breakdown.hasUnknown)}</strong> total
            {(breakdown.sharedFolders.length > 0 || breakdown.sharedImages.length > 0) && ' (shared items counted once)'}
          </p>
        </div>
        <div className="page-actions">
          {singleUpdate && isAdmin && (
            <button
              type="button"
              className="btn primary"
              onClick={() => navigate(`/docker/${encodeURIComponent(entry.name)}/${encodeURIComponent(singleUpdate.name)}/review`)}
            >
              Update {singleUpdate.name} to {singleUpdate.update.tag}
            </button>
          )}
          {updatables.length > 1 && isAdmin && (
            <button
              type="button"
              className="btn primary"
              onClick={() => navigate(distinctTargets.size === 1 ? `/docker/${encodeURIComponent(entry.name)}/${encodeURIComponent(updatables[0].name)}/review` : '/updates')}
            >
              {distinctTargets.size === 1 ? `Update to ${updatables[0].update.tag}` : `${updatables.length} updates`}
            </button>
          )}
          {!updatables.length && manual && (
            <span className="pill warn">{manual.update.tag} manual update</span>
          )}
        </div>
      </div>

      {!breakdown.measured && (
        <Banner tone="info" title="Not measured yet">
          Storage sizes will appear once the next measurement of {entry.name} finishes.
        </Banner>
      )}

      <div className="p3-stack">
        {breakdown.measured && topTotal > 0 && (
          <section className="surface panel">
            <div className="panel-head">
              <h2>Space breakdown</h2>
              <span className="mono"><strong>{fmtMeasuredBytes(breakdown.totalBytes, breakdown.hasUnknown)}</strong></span>
            </div>
            <div className="segbar" role="img" aria-label={`Space breakdown for ${project}`}>
              {breakdown.topSegments.map((seg) => {
                const pct = (seg.bytes / topTotal) * 100;
                const bg = colorOf(seg.key, seg.kind);
                const cls = [pct < 2.2 ? 'minvis' : '', topBarSeps.has(seg.key) ? 'is-alt-sep' : ''].filter(Boolean).join(' ');
                return (
                  <i
                    key={seg.key}
                    className={cls || undefined}
                    style={{ width: `${pct.toFixed(2)}%`, background: bg }}
                    title={`${seg.label}: ${fmtBytes(seg.bytes)}`}
                  />
                );
              })}
            </div>
            <div className="segbar-legend" style={{ marginTop: 10 }}>
              {breakdown.topSegments.map((seg) => {
                const bg = colorOf(seg.key, seg.kind);
                return (
                  <span key={seg.key}>
                    <b style={{ background: bg }} />
                    {seg.label} <em>{fmtBytes(seg.bytes)}{seg.shared ? ' · shared' : ''}</em>
                  </span>
                );
              })}
            </div>

            {isNum(breakdown.zoomTotal) && breakdown.zoomTotal > 0 && (
              <div style={{ marginTop: 20, paddingTop: 18, borderTop: '1px solid var(--rule)' }}>
                <div className="segbar-head" style={{ marginBottom: 8 }}>
                  <span className="segbar-title" style={{ color: 'var(--srv)' }}>
                    {breakdown.zoomTitle} ({fmtBytes(breakdown.zoomTotal)})
                  </span>
                  <span className="small muted">At container scale</span>
                </div>
                <div className="segbar" role="img" aria-label={breakdown.zoomTitle}>
                  {breakdown.zoomSegments.map((seg) => {
                    const pct = (seg.bytes / breakdown.zoomTotal) * 100;
                    const cls = [pct < 2 ? 'minvis' : '', zoomBarSeps.has(seg.key) ? 'is-alt-sep' : ''].filter(Boolean).join(' ');
                    return (
                      <i
                        key={seg.key}
                        className={cls || undefined}
                        style={{ width: `${pct.toFixed(2)}%`, background: colorOf(seg.key, null) }}
                        title={`${seg.label}: ${fmtBytes(seg.bytes)}`}
                      />
                    );
                  })}
                </div>
                <div className="segbar-legend" style={{ marginTop: 8 }}>
                  {breakdown.zoomSegments.map((seg) => (
                    <a key={seg.key} href={seg.to} onClick={go(seg.to)}>
                      <b style={{ background: colorOf(seg.key, null) }} />
                      {seg.label} <em>{fmtBytes(seg.bytes)}</em>
                    </a>
                  ))}
                </div>
              </div>
            )}
          </section>
        )}

        <section className="surface panel p3-table-panel">
          <div className="panel-head" style={{ padding: '10px 0 2px' }}><h2>Containers</h2></div>
          <div className="p3-table-scroll">
            <table className="data">
              <thead>
                <tr>
                  <th>Container</th>
                  <th>Status</th>
                  <th>Version</th>
                  <th className="r">CPU</th>
                  <th className="r">RAM</th>
                  <th className="r">Own size</th>
                </tr>
              </thead>
              <tbody>
                {breakdown.members.map((c) => {
                  const own = breakdown.ownByContainer.get(c.name);
                  const to = `/docker/${encodeURIComponent(entry.name)}/${encodeURIComponent(c.name)}`;
                  const tone = c.health === 'unhealthy' ? 'bad' : c.status === 'stopped' ? 'off' : c.status === 'running' ? 'good' : 'warn';
                  return (
                    <tr key={c.name} className={c.status === 'stopped' ? 'stopped' : ''}>
                      <td>
                        <a className="row-link" href={to} onClick={go(to)}>
                          <span className="sw" style={{ background: colorOf(`c:${c.name}`) }} />
                          {c.name}
                        </a>
                        {c.health === 'unhealthy' && <div className="small" style={{ color: 'var(--bad)', marginTop: 3 }}>Unhealthy</div>}
                      </td>
                      <td>
                        <span className="status-inline">
                          <StatusDot tone={tone} />
                          {c.health === 'unhealthy' ? 'Unhealthy' : c.status === 'stopped' ? 'Stopped' : 'Running'}
                        </span>
                      </td>
                      <td className="mono small">{c.tag || DASH}</td>
                      <td className="r mono">{c.status === 'stopped' ? DASH : fmtCpu(c.cpu)}</td>
                      <td className="r mono">{isNum(c.memory?.used) ? fmtBytes(c.memory.used) : DASH}</td>
                      <td className="r mono"><strong>{fmtMeasuredBytes(own?.bytes, own?.hasUnknown)}</strong></td>
                    </tr>
                  );
                })}
                {(breakdown.sharedFolders.length > 0 || breakdown.sharedImages.length > 0) && (
                  <tr className="p3-subhead-row">
                    <td colSpan={6}>Shared folders</td>
                  </tr>
                )}
                {breakdown.sharedFolders.map((sf) => (
                  <tr key={`sf:${sf.source}`}>
                    <td>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 9, fontWeight: 700 }}>
                        <span className="sw" style={{ background: colorOf(`sf:${sf.source}`) }} />
                        <span className="mono small break-all">{sf.source}</span>
                      </span>
                      <div className="shared-inline">
                        Shared by{' '}
                        {sf.users.map((u, idx) => (
                          <React.Fragment key={u}>
                            {idx > 0 && ', '}
                            <a href={`/docker/${encodeURIComponent(entry.name)}/${encodeURIComponent(u)}`} onClick={go(`/docker/${encodeURIComponent(entry.name)}/${encodeURIComponent(u)}`)}>
                              {u}
                            </a>
                          </React.Fragment>
                        ))}
                      </div>
                    </td>
                    <td><span className="pill info">Counted once</span></td>
                    <td className="mono small muted">{sf.type || 'bind'}</td>
                    <td className="r muted">{DASH}</td>
                    <td className="r muted">{DASH}</td>
                    <td className="r mono"><strong>{isNum(sf.bytes) ? fmtBytes(sf.bytes) : DASH}</strong></td>
                  </tr>
                ))}
                {breakdown.sharedImages.map((si) => (
                  <tr key={`si:${si.source}`}>
                    <td>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 9, fontWeight: 700 }}>
                        <span className="sw" style={{ background: colorOf(`si:${si.source}`) }} />
                        <span className="mono small break-all">{si.source || 'Shared image'}</span>
                      </span>
                      <div className="shared-inline">
                        Shared by{' '}
                        {si.users.map((u, idx) => (
                          <React.Fragment key={u}>
                            {idx > 0 && ', '}
                            <a href={`/docker/${encodeURIComponent(entry.name)}/${encodeURIComponent(u)}`} onClick={go(`/docker/${encodeURIComponent(entry.name)}/${encodeURIComponent(u)}`)}>
                              {u}
                            </a>
                          </React.Fragment>
                        ))}
                      </div>
                    </td>
                    <td><span className="pill info">Counted once</span></td>
                    <td className="mono small muted">image</td>
                    <td className="r muted">{DASH}</td>
                    <td className="r muted">{DASH}</td>
                    <td className="r mono"><strong>{isNum(si.bytes) ? fmtBytes(si.bytes) : DASH}</strong></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {breakdown.unknownDiskParts.length > 0 && (
          <section className="surface panel">
            <div className="panel-head">
              <h2>Disk not known</h2>
              <span className="pill warn">Excluded from stack total</span>
            </div>
            <div className="p3-table-scroll">
              <table className="data compact">
                <thead><tr><th>Path / Volume</th><th>Used by</th><th className="r">Size</th></tr></thead>
                <tbody>
                  {breakdown.unknownDiskParts.map((p, i) => (
                    <tr key={`unk-${p.source || i}`}>
                      <td className="mono small break-all">{p.source || DASH}</td>
                      <td className="small">{(p.users || []).join(', ') || DASH}</td>
                      <td className="r mono">{isNum(p.bytes) ? fmtBytes(p.bytes) : DASH}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {breakdown.networkParts.length > 0 && (
          <section className="surface panel">
            <div className="panel-head">
              <h2>Not on this server</h2>
              <span className="pill info">Excluded from stack total</span>
            </div>
            <div className="p3-table-scroll">
              <table className="data compact">
                <thead><tr><th>Path</th><th>Used by</th><th className="r">Size</th></tr></thead>
                <tbody>
                  {breakdown.networkParts.map((p, i) => (
                    <tr key={`${p.source}-${i}`}>
                      <td className="mono small break-all">{p.source || DASH}</td>
                      <td className="small">{(p.users || []).join(', ') || DASH}</td>
                      <td className="r mono">{isNum(p.bytes) ? fmtBytes(p.bytes) : DASH}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {breakdown.diskBoxes.length > 0 && (
          <section className="surface panel" style={{ padding: '18px 22px' }}>
            <div className="panel-head" style={{ marginBottom: 12 }}>
              <h2>Where it lives</h2>
              {breakdown.verdict && (
                <span className={`verdict ${breakdown.splitAcrossDisks ? 'split' : 'same'}`}>
                  {breakdown.verdict}
                </span>
              )}
            </div>
            <div className="pbox-grid compact">
              {breakdown.diskBoxes.map((box) => (
                <div key={box.disk.id} className={`pbox${box.items.length ? ' active' : ''}`}>
                  <div className="pbox-head">
                    <a href={`${basePath}/storage`} className="pbox-name" onClick={go(`${basePath}/storage`)}>
                      {box.label}
                    </a>
                    <span className="pill">{box.disk.drives?.every((dr) => dr.ssd) ? 'SSD' : 'HDD'}</span>
                  </div>
                  {box.items.length ? (
                    <div className="pbox-items">
                      {box.items.map((it) => {
                        const content = (
                          <>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                              <span className="sw" style={{ background: colorOf(it.key) }} />
                              <div style={{ minWidth: 0 }}>
                                <strong style={{ fontSize: 12.5 }}>{it.title}</strong>
                                <small>{it.sub}</small>
                              </div>
                            </div>
                            <span className="mono small"><strong>{fmtMeasuredBytes(it.bytes, it.hasUnknown)}</strong></span>
                          </>
                        );
                        return it.to ? (
                          <a key={it.key} className="pbox-part" href={it.to} onClick={go(it.to)}>{content}</a>
                        ) : (
                          <div key={it.key} className="pbox-part">{content}</div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="pbox-empty">Nothing from this stack here</div>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
