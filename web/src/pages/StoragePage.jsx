import React, { useMemo, useState } from 'react';
import { api } from '../lib/api.js';
import { DASH, fmtBytes, fmtTime, isNum } from '../lib/format.js';
import { barSegmentSeparators, buildServerEntries, resolveAppColor, serverAppColorMap, serverBasePath } from '../lib/servers.js';
import {
  appsOnDisk,
  fmtMeasuredBytes,
  serverStorageTotals,
  zoomedAppSegments,
} from '../lib/storage.js';
import { Crumbs, TriBar } from '../components/StorageUi.jsx';
import { Icon } from '../components/Icons.jsx';
import { Banner, EmptyState, Spinner } from '../components/Ui.jsx';

export function StoragePage({
  id,
  overview,
  overviewError,
  onRefreshOverview,
  storage,
  storageError,
  onRefreshStorage,
  user,
  navigate,
  onNotify,
}) {
  const isAdmin = user?.role === 'admin';
  const [starting, setStarting] = useState(false);
  const [measureError, setMeasureError] = useState('');
  const fallbackLabel = id.startsWith('proxmox/') ? id.slice(8) : id.replace(/^docker\//, '');

  const entry = useMemo(() => buildServerEntries(overview, storage).find((e) => e.id === id) || null, [overview, storage, id]);
  const storageServer = entry?.storage || null;
  const totals = useMemo(() => serverStorageTotals(storageServer), [storageServer]);

  const zoomSegs = useMemo(() => {
    if (!storageServer) return [];
    return zoomedAppSegments(storageServer, {
      ociApps: entry?.kind === 'oci' ? (overview?.apps || []).filter((a) => a.server === entry.serverId) : [],
      dockerContainers: (overview?.docker || []).filter((c) => c.host === entry?.name),
    });
  }, [storageServer, overview, entry?.kind, entry?.serverId, entry?.name]);
  const zoomTotal = zoomSegs.reduce((s, x) => s + x.bytes, 0);

  // Stable per-server color map sorted by identity/name (same colors across every page).
  // Colliding adjacent bar segments keep the app's exact color and get a subtle separator style.
  const baseColorMap = useMemo(() => serverAppColorMap(entry), [entry]);
  const barSeparators = useMemo(() => barSegmentSeparators(zoomSegs, baseColorMap), [zoomSegs, baseColorMap]);
  const swatchFor = (key, kind) => {
    if (kind === 'internal' || key === 'cross-shared') return 'var(--other-bar)';
    return resolveAppColor(entry, key, 'var(--other-bar)');
  };

  const measureAgain = async () => {
    if (!storageServer) return;
    setStarting(true);
    setMeasureError('');
    try {
      await api.post('/api/storage/measure', { server: storageServer.id });
      onNotify?.(`Measuring storage on ${entry.name}…`, 'info');
      await onRefreshStorage?.();
    } catch (err) {
      setMeasureError(err.message);
      onNotify?.(err.message, 'bad');
    } finally {
      setStarting(false);
    }
  };

  if (!overview && overviewError) {
    return (
      <div>
        <Crumbs items={[{ label: 'Servers', to: '/' }, { label: fallbackLabel }, { label: 'Storage' }]} navigate={navigate} />
        <Banner tone="bad" title="Could not load server" action={<button type="button" className="btn sm" onClick={onRefreshOverview}>Retry</button>}>
          {overviewError}
        </Banner>
      </div>
    );
  }

  if (!overview) {
    return (
      <div>
        <Crumbs items={[{ label: 'Servers', to: '/' }, { label: fallbackLabel, to: serverBasePath(id) }, { label: 'Storage' }]} navigate={navigate} />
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

  const label = entry.kind === 'oci' ? 'OCI' : 'Docker';
  const basePath = entry.path || serverBasePath(entry.id);
  const go = (to) => (e) => { e.preventDefault(); navigate(to); };

  const measureButton = isAdmin && storageServer ? (
    <button
      type="button"
      className="btn"
      disabled={starting || totals.measuring}
      onClick={measureAgain}
    >
      {(starting || totals.measuring) ? (
        <><Spinner size={14} /> Measuring…</>
      ) : (
        <><Icon.Refresh /> Measure again</>
      )}
    </button>
  ) : null;

  return (
    <div data-slot={entry.slot} className="v2-enter">
      <Crumbs
        items={[
          { label: 'Servers', to: '/' },
          { label: entry.name, to: basePath },
          { label: 'Storage' },
        ]}
        navigate={navigate}
      />

      <div className="page-head">
        <div>
          <span className="eyebrow" style={{ color: 'var(--srv)' }}>{entry.name} · Storage</span>
          <h1>
            {isNum(totals.used) ? fmtBytes(totals.used) : DASH}{' '}
            <span className="muted" style={{ fontWeight: 500 }}>
              of {isNum(totals.total) ? fmtBytes(totals.total) : DASH} used
            </span>
          </h1>
          <p className="lede">
            {label} uses <strong>{isNum(totals.apps) ? fmtBytes(totals.apps) : DASH}</strong>; everything else (OS, VMs, backups) is grouped in gray as Other ({isNum(totals.other) ? fmtBytes(totals.other) : DASH}).
            {totals.at && <span className="p3-measured">Measured {fmtTime(totals.at)}</span>}
          </p>
        </div>
        {measureButton && <div className="page-actions">{measureButton}</div>}
      </div>

      {storageError && (
        <Banner
          tone="warn"
          title="Could not refresh storage measurements"
          action={<button type="button" className="btn sm" onClick={onRefreshStorage}>Retry</button>}
        >
          {storageError}
        </Banner>
      )}

      {measureError && (
        <Banner tone="warn" title="Could not start measurement">
          {measureError}
        </Banner>
      )}

      {/* Three distinct states when `at === null`: measuring, error, or not measured yet */}
      {storageServer && totals.isFirstMeasure && totals.measuring && (
        <Banner tone="info" title="Measuring for the first time">
          <span className="working-inline">
            <Spinner size={14} />
            Scanning disks on {entry.name}. Results will appear automatically when finished.
          </span>
        </Banner>
      )}

      {storageServer && totals.isFirstMeasure && !totals.measuring && totals.error && (
        <Banner
          tone="warn"
          title="First measurement failed"
          action={isAdmin && <button type="button" className="btn sm" disabled={starting} onClick={measureAgain}>Measure again</button>}
        >
          {totals.error}
        </Banner>
      )}

      {storageServer && totals.isFirstMeasure && !totals.measuring && !totals.error && (
        <Banner
          tone="info"
          title="Not measured yet"
          action={isAdmin && <button type="button" className="btn sm" disabled={starting} onClick={measureAgain}>Measure again</button>}
        >
          This server has not been measured yet. Start a scan to see disk usage by app.
        </Banner>
      )}

      {storageServer && !totals.isFirstMeasure && totals.measuring && (
        <Banner tone="info" title="Measurement in progress">
          <span className="working-inline">
            <Spinner size={14} />
            Scanning disks on {entry.name}. Showing the last completed figures until this run finishes.
          </span>
        </Banner>
      )}

      {storageServer && !totals.isFirstMeasure && totals.error && (
        <Banner
          tone="warn"
          title={`Last measurement failed — showing data from ${fmtTime(totals.at)}`}
          action={isAdmin && <button type="button" className="btn sm" disabled={starting} onClick={measureAgain}>Measure again</button>}
        >
          {totals.error}
        </Banner>
      )}

      {!storageServer && !storageError && (
        <EmptyState
          title="Storage data not available yet"
          message="Waiting for the first storage report from this server."
        />
      )}

      {storageServer && (
        <div className="p3-stack">
          <section className="surface panel">
            <div className="panel-head">
              <h2>All disks combined</h2>
              <span className="mono small muted">
                {totals.disks.length} {entry.kind === 'oci' ? 'physical disk' : 'disk'}{totals.disks.length === 1 ? '' : 's'}
              </span>
            </div>
            <TriBar
              appBytes={totals.apps}
              otherBytes={totals.other}
              totalBytes={totals.total}
              label={label}
            />

            {zoomTotal > 0 && (
              <div style={{ marginTop: 22, paddingTop: 18, borderTop: '1px solid var(--rule)' }}>
                <div className="segbar-head" style={{ marginBottom: 8 }}>
                  <span className="segbar-title" style={{ color: 'var(--srv)' }}>
                    Inside {label} ({fmtBytes(zoomTotal)})
                  </span>
                  <span className="small muted">Zoomed in — app space only (each byte counted once)</span>
                </div>
                <div className="segbar" role="img" aria-label={`Inside ${label}`}>
                  {zoomSegs.map((seg) => {
                    const pct = (seg.bytes / zoomTotal) * 100;
                    const bg = swatchFor(seg.key, seg.kind);
                    const cls = [pct < 2 ? 'minvis' : '', barSeparators.has(seg.key) ? 'is-alt-sep' : ''].filter(Boolean).join(' ');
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
                  {zoomSegs.map((seg) => {
                    const bg = swatchFor(seg.key, seg.kind);
                    const inner = (
                      <>
                        <b style={{ background: bg }} />
                        {seg.label} <em>{fmtBytes(seg.bytes)}</em>
                      </>
                    );
                    return seg.to ? (
                      <a key={seg.key} href={seg.to} onClick={go(seg.to)}>{inner}</a>
                    ) : (
                      <span key={seg.key}>{inner}</span>
                    );
                  })}
                </div>
              </div>
            )}
            {totals.unplaced > 0 && (
              <div className="small muted" style={{ marginTop: 14, paddingTop: 12, borderTop: '1px dashed var(--rule-strong)' }}>
                Measured without knowing the disk: <strong className="mono">{fmtBytes(totals.unplaced)}</strong>
              </div>
            )}
          </section>

          {totals.disks.length > 0 && (
            <div className="disk-grid">
              {totals.disks.map((d) => {
                const { apps, internals } = appsOnDisk(storageServer, d.id, {
                  ociApps: entry?.kind === 'oci' ? (overview?.apps || []).filter((a) => a.server === entry.serverId) : [],
                  dockerContainers: (overview?.docker || []).filter((c) => c.host === entry.name),
                });
                const driveDesc = (d.drives || [])
                  .map((dr) => String(dr.model || dr.name || '').replace(/\s*\((?:SSD|HDD|NVMe)\)\s*$/i, '').trim())
                  .filter(Boolean)
                  .join(', ');
                return (
                  <section key={d.id} className="surface panel disk-card">
                    <div className="panel-head" style={{ marginBottom: 0 }}>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <h2 className="mono">{(d.names || []).join(', ') || d.id}</h2>
                          {d.drives?.length > 0 && (
                            <span className="pill">{d.drives.every((dr) => dr.ssd) ? 'SSD' : d.drives.some((dr) => dr.ssd) ? 'Mixed' : 'HDD'}</span>
                          )}
                        </div>
                        <div className="small muted">{driveDesc || d.id}</div>
                      </div>
                      <span className="mono small">
                        <strong>{fmtBytes(d.used)}</strong> / {fmtBytes(d.total)}
                      </span>
                    </div>

                    <TriBar
                      appBytes={d.apps}
                      otherBytes={d.other}
                      totalBytes={d.total}
                      label={label}
                    />

                    {(apps.length > 0 || internals.length > 0) ? (
                      <div>
                        <div className="segbar-title" style={{ marginBottom: 8 }}>On this disk</div>
                        <div className="disk-links">
                          {apps.map((a) => (
                            a.to ? (
                              <a key={a.key} className="disk-link" href={a.to} onClick={go(a.to)}>
                                <span className="sw" style={{ background: swatchFor(a.key, 'app') }} />
                                {a.label} <span className="muted mono small">{fmtMeasuredBytes(a.bytes, a.hasUnknown)}</span>
                              </a>
                            ) : (
                              <span key={a.key} className="disk-link">
                                <span className="sw" style={{ background: a.key === 'cross-shared' ? 'var(--other-bar)' : swatchFor(a.key, 'app') }} />
                                {a.label}{a.known === false ? ' (removed)' : ''}{' '}
                                <span className="muted mono small">{fmtMeasuredBytes(a.bytes, a.hasUnknown)}</span>
                              </span>
                            )
                          ))}
                          {internals.map((it) => (
                            <span key={it.key} className="disk-link">
                              <span className="sw" style={{ background: 'var(--other-bar)' }} />
                              {it.label} <span className="muted mono small">{isNum(it.bytes) ? fmtBytes(it.bytes) : DASH}</span>
                            </span>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div className="small muted">No containers on this disk — all Other.</div>
                    )}
                  </section>
                );
              })}
            </div>
          )}

          {totals.unknownDiskParts.length > 0 && (
            <section className="surface panel">
              <div className="panel-head">
                <h2>Disk not known</h2>
                <span className="pill warn">Excluded from disk totals</span>
              </div>
              <div className="p3-table-scroll">
                <table className="data compact">
                  <thead>
                    <tr>
                      <th>Path / Volume</th>
                      <th>Used by</th>
                      <th className="r">Size</th>
                    </tr>
                  </thead>
                  <tbody>
                    {totals.unknownDiskParts.map((p, i) => (
                      <tr key={`unk-${p.source || p.volume || i}`}>
                        <td className="mono small break-all">{p.source || p.path || p.volume || DASH}</td>
                        <td className="small">{(p.users || []).join(', ') || (p.vmid ? `CT ${p.vmid}` : DASH)}</td>
                        <td className="r mono">{isNum(p.bytes) ? fmtBytes(p.bytes) : DASH}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {totals.networkParts.length > 0 && (
            <section className="surface panel">
              <div className="panel-head">
                <h2>Not on this server</h2>
                <span className="pill info">Excluded from disk totals</span>
              </div>
              <div className="p3-table-scroll">
                <table className="data compact">
                  <thead>
                    <tr>
                      <th>Path</th>
                      <th>Used by</th>
                      <th className="r">Size</th>
                    </tr>
                  </thead>
                  <tbody>
                    {totals.networkParts.map((p, i) => (
                      <tr key={`${p.source}-${i}`}>
                        <td className="mono small break-all">{p.source || p.path || DASH}</td>
                        <td>
                          {(p.users || []).length ? (
                            <span className="shared-inline" style={{ marginTop: 0 }}>
                              {p.users.map((u, idx) => {
                                const exists = (overview?.docker || []).some((c) => c.host === entry.name && c.name === u);
                                return (
                                  <React.Fragment key={u}>
                                    {idx > 0 && ', '}
                                    {exists ? (
                                      <a
                                        href={`/docker/${encodeURIComponent(entry.name)}/${encodeURIComponent(u)}`}
                                        onClick={go(`/docker/${encodeURIComponent(entry.name)}/${encodeURIComponent(u)}`)}
                                      >
                                        {u}
                                      </a>
                                    ) : (
                                      <span className="muted">{u} (removed)</span>
                                    )}
                                  </React.Fragment>
                                );
                              })}
                            </span>
                          ) : DASH}
                        </td>
                        <td className="r mono">{isNum(p.bytes) ? fmtBytes(p.bytes) : DASH}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
