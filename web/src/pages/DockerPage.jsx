import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import { DASH, dockerImageLabel, fmtBytes, fmtClock, fmtCpu, fmtOpKind, fmtOpStep, fmtTime, fmtUptime, isNum, liveDocker, newVersion, orDash, shortDigest } from '../lib/format.js';
import { byHand, canCheckUpdates, canUpdate, checkOneResult } from '../lib/hosts.js';
import { canSelfUpdate } from '../lib/version.js';
import { buildServerEntries, resolveAppColor, serverBasePath } from '../lib/servers.js';
import { dockerContainerStorageBreakdown, fmtMeasuredBytes } from '../lib/storage.js';
import { DockerStatus } from '../components/DockerStatus.jsx';
import { Crumbs } from '../components/StorageUi.jsx';
import { Icon } from '../components/Icons.jsx';
import { Banner, CopyButton, LoadingCards, Modal, Spinner, Working } from '../components/Ui.jsx';

const AGAIN = 30000;
const ASKS = {
  stop: { title: 'Stop', done: 'stopped', text: 'It stays off until someone starts it again.' },
  restart: { title: 'Restart', done: 'restarted', text: 'It will not answer for a moment.' },
};

function Logs({ path, onNotify }) {
  const [lines, setLines] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const box = useRef(null);

  const load = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      setLines((await api.get(`${path}/logs?lines=200`)).lines);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }, [path]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight; }, [lines]);

  return (
    <>
      {error && <Banner tone="bad" title="Could not read the logs">{error}</Banner>}
      <div className="panel log-card page-measure">
        <div className="log-head">
          <div className="log-head-left"><Icon.Terminal /> Last 200 lines</div>
          <div className="row">
            <CopyButton value={(lines || []).map((l) => (l.t ? `${l.t} ${l.text}` : l.text)).join('\n')} onNotify={onNotify} />
            <button type="button" className="btn sm" disabled={busy} onClick={load}>{busy ? <><Spinner size={13} /> Reading…</> : <><Icon.Refresh /> Refresh</>}</button>
          </div>
        </div>
        <div className="log-body" ref={box} tabIndex={0} role="region" aria-label="Container logs">
          {lines?.map((l, i) => (
            <div key={i} className="log-line plain">
              <span className="log-ts" title={l.t || undefined}>{l.t ? fmtClock(l.t) : ''}</span>
              <span className="log-msg">{l.text}</span>
            </div>
          ))}
          {lines && !lines.length && <span className="log-ts">This container has not written anything.</span>}
        </div>
      </div>
    </>
  );
}

// The versions kept on the host, to go back to one of them with its data.
function Backups({ path, page, busy, navigate }) {
  const [found, setFound] = useState(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setError('');
    try {
      setFound(await api.get(`${path}/saves`));
    } catch (err) {
      setError(err.message);
    }
  }, [path]);
  useEffect(() => { if (!busy) load(); }, [load, busy]);

  if (error) return <Banner tone="bad" title="Could not read the backups" action={<button type="button" className="btn sm" onClick={load}>Retry</button>}>{error}</Banner>;
  if (!found) return <Working inline text="Looking on the host…" />;
  return (
    <div className="field-stack">
      {found.kept.length > 0 && (
        <Banner tone="warn" title="Folders kept for you to look at">
          They may have data that is not in the app. Nothing removes them but you: <span className="mono break-all">{found.kept.map((k) => k.path).join(', ')}</span>
        </Banner>
      )}
      <div className="panel review-narrow">
        <div className="panel-title">Versions to go back to</div>
        {found.saves.length ? (
          <table className="t cards">
            <thead><tr><th>Version</th><th>Saved</th><th>Data</th><th className="r">Actions</th></tr></thead>
            <tbody>
              {found.saves.map((s) => (
                <tr key={s.id} className="no-chk">
                  <td className="mono">{orDash(s.tag)}</td>
                  <td data-label="Saved">{fmtTime(s.time)}</td>
                  <td data-label="Data" className="mono small">{fmtBytes(s.bytes)}</td>
                  <td className="actions-cell"><div className="row-actions"><button type="button" className="btn sm" disabled={busy} onClick={() => navigate(`${page}/review?save=${s.id}`)}>Go back</button></div></td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <p className="small muted">Each update saves the version it replaces, with its data. The last two are kept here.</p>}
      </div>
    </div>
  );
}

export function DockerPage({ host, name, overview, storage, user, navigate, onNotify, onRefreshOverview }) {
  const isAdmin = user?.role === 'admin';
  const path = `/api/docker/${host}/${name}`;
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState('overview');
  const [asking, setAsking] = useState(null);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkNotice, setCheckNotice] = useState(null);

  const turn = useRef(0);
  const checkTurn = useRef(0);
  const load = useCallback(async () => {
    const mine = ++turn.current; // only the last one asked for counts, also when it fails
    try {
      const found = await api.get(path);
      if (mine !== turn.current) return null;
      setDetail(found);
      setError('');
      return found;
    } catch (err) {
      if (mine !== turn.current) return null;
      setError(err.message);
      if (err.status === 404) setDetail(null);
      return null;
    }
  }, [path]);

  const checkUpdates = async () => {
    const mine = ++checkTurn.current;
    setChecking(true);
    setCheckNotice(null);
    try {
      const res = await api.post('/api/versions/check', { host, name });
      const fresh = await load();
      await onRefreshOverview?.();
      if (mine !== checkTurn.current) return;
      const outcome = checkOneResult(res, fresh);
      if (outcome.kind === 'error') setCheckNotice({ tone: 'bad', text: outcome.message });
      else if (outcome.kind === 'up-to-date') setCheckNotice({ tone: 'good', text: outcome.message });
    } catch (err) {
      if (mine === checkTurn.current) setCheckNotice({ tone: 'bad', text: err.message });
    } finally {
      if (mine === checkTurn.current) setChecking(false);
    }
  };

  const row = overview?.docker?.find((a) => a.host === host && a.name === name);
  // Again when its state changes, and now and then for the time it has been up.
  useEffect(() => {
    load();
    const timer = setInterval(() => { if (document.visibilityState !== 'hidden') load(); }, AGAIN);
    return () => clearInterval(timer);
  }, [load, row?.status, row?.health, row?.operation?.id]);

  const power = async (action) => {
    setBusy(true);
    try {
      await api.post(`${path}/power`, { action });
      onNotify?.(`${name} ${ASKS[action]?.done ?? 'started'}.`, 'good');
    } catch (err) {
      onNotify?.(err.message, 'bad');
    }
    await Promise.all([load(), onRefreshOverview?.()]);
    setAsking(null);
    setBusy(false);
  };

  const serverEntry = useMemo(() => buildServerEntries(overview, storage).find((e) => e.id === `docker/${host}`) || null, [overview, storage, host]);
  const storeInfo = useMemo(() => dockerContainerStorageBreakdown(serverEntry?.storage, name), [serverEntry?.storage, name]);
  const encHost = encodeURIComponent(host);
  const hostBasePath = serverEntry?.path || serverBasePath('docker', host);
  const project = detail?.project ?? row?.project ?? null;
  const projectCount = useMemo(
    () => (project ? (overview?.docker || []).filter((c) => c.host === host && c.project === project).length : 0),
    [overview?.docker, host, project],
  );
  const hasMultiStack = Boolean(project && projectCount > 1);
  const ownColor = useMemo(
    () => resolveAppColor(serverEntry, { kind: 'docker', project, name }, 'var(--srv, var(--accent))'),
    [serverEntry, project, name],
  );
  const knownContainers = useMemo(
    () => new Set((overview?.docker || []).filter((c) => c.host === host).map((c) => c.name)),
    [overview?.docker, host],
  );
  const crumbs = [
    { label: 'Servers', to: '/' },
    { label: host, to: hostBasePath },
    { label: 'Docker', to: `${hostBasePath}/apps` },
    ...(hasMultiStack ? [{ label: project, to: `${hostBasePath}/stacks/${encodeURIComponent(project)}` }] : []),
    { label: name },
  ];
  const go = (to) => (e) => { e.preventDefault(); navigate(to); };

  if (!detail) {
    return (
      <div data-slot={serverEntry?.slot}>
        <Crumbs items={crumbs} navigate={navigate} />
        {error ? <Banner tone="bad" title="Could not load the container" action={<button type="button" className="btn sm" onClick={load}>Retry</button>}>{error}</Banner> : <LoadingCards count={1} />}
      </div>
    );
  }

  const source = overview?.sources?.docker?.[host];
  const app = liveDocker(detail, row, source?.asOf);
  const trouble = source?.error || error;
  const working = Boolean(app.operation);
  const hand = byHand(app);
  const selfCanUpdate = Boolean(app.self && canSelfUpdate(app));
  const tabs = [['overview', 'Overview'], ...(isAdmin ? [['logs', 'Logs'], ...(app.self ? [] : [['backups', 'Backups']])] : [])];

  return (
    <div data-slot={serverEntry?.slot}>
      <Crumbs items={crumbs} navigate={navigate} />
      <div className="page-head">
        <div>
          <span className="eyebrow">Docker · {host}{app.project ? ` · ${app.project}` : ''}</span>
          <h1>{name}</h1>
          <p className="lede mono small break-all">{dockerImageLabel(app)}{app.built && <> <span className="tag">Built locally</span></>}</p>
        </div>
        {isAdmin && (!app.self || selfCanUpdate) && (
          <div className="page-actions">
            {canCheckUpdates(app) && (
              <button type="button" className="btn" disabled={checking || busy || working} onClick={checkUpdates}>
                {checking ? <><Spinner size={14} /> Checking…</> : <><Icon.Refresh /> Check this container</>}
              </button>
            )}
            {canUpdate(app) && <button type="button" className="btn primary" disabled={busy || working} onClick={() => navigate(`/docker/${host}/${name}/review`)}>Update</button>}
            {!app.self && (app.status === 'stopped' ? (
              <button type="button" className={`btn ${canUpdate(app) ? '' : 'primary'}`} disabled={busy || working} onClick={() => power('start')}>{busy ? <><Spinner size={14} /> Starting…</> : 'Start'}</button>
            ) : (
              <>
                <button type="button" className="btn" disabled={busy || working} onClick={() => setAsking('restart')}>Restart</button>
                <button type="button" className="btn danger" disabled={busy || working} onClick={() => setAsking('stop')}>Stop</button>
              </>
            ))}
          </div>
        )}
      </div>

      {trouble && <Banner tone="warn" title={source?.asOf ? `Showing how it was at ${fmtTime(source.asOf)}` : `${host} does not answer`}>{trouble}</Banner>}
      {working && (
        <Banner tone="info" title={`${fmtOpKind(app.operation.kind)}: ${fmtOpStep(app.operation.kind, app.operation.step)}`} action={<button type="button" className="btn sm" onClick={() => navigate(`/operations/${app.operation.id}`)}>Open</button>}>
          An operation is running on this app.
        </Banner>
      )}
      {checkNotice && (
        <Banner tone={checkNotice.tone} title={checkNotice.tone === 'bad' ? 'Could not look for a new version' : checkNotice.text}>
          {checkNotice.tone === 'bad' ? checkNotice.text : null}
        </Banner>
      )}
      {app.update && !working && (!app.self || selfCanUpdate) && (hand
        ? <Banner tone="info" title={`${newVersion(app)}, to be updated by hand`} action={isAdmin && <button type="button" className="btn sm" onClick={() => navigate(`/docker/${host}/${name}/review`)}>See why</button>}>{hand.join(' ')}</Banner>
        : <Banner tone="info" title={newVersion(app)} />)}
      {app.checkError && checkNotice?.tone !== 'bad' && <Banner tone="warn" title="Could not look for a new version">{app.checkError}</Banner>}
      {app.self && (
        <Banner tone="info" title="This is the console itself">
          {selfCanUpdate
            ? 'It can be updated from here. Stopping and restarting are disabled.'
            : 'It cannot be updated, stopped or restarted from here.'}
        </Banner>
      )}

      <div className="tabs" role="tablist" aria-label="Container tabs">
        {tabs.map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>{label}</button>
        ))}
      </div>

      {tab === 'logs' && isAdmin && <Logs path={path} onNotify={onNotify} />}

      {tab === 'backups' && isAdmin && <Backups path={path} page={`/docker/${host}/${name}`} busy={working} navigate={navigate} />}

      {tab === 'overview' && (
        <div className="p3-stack">
          <div className="p3-facts" style={{ marginBottom: 0 }}>
            <div className="p3-fact"><span>Image</span><b>{isNum(storeInfo.imageBytes) ? fmtBytes(storeInfo.imageBytes) : DASH}</b></div>
            <div className="p3-fact"><span>Writable layer</span><b>{isNum(storeInfo.layerBytes) ? fmtBytes(storeInfo.layerBytes) : DASH}</b></div>
            <div className="p3-fact"><span>Data</span><b>{storeInfo.measured && isNum(storeInfo.dataBytes) ? fmtBytes(storeInfo.dataBytes) : DASH}</b></div>
            <div className="p3-fact"><span>Own size</span><b style={{ color: ownColor }}>{fmtMeasuredBytes(storeInfo.ownTotalBytes, storeInfo.hasOwnUnknown)}</b></div>
            <div className="p3-fact"><span>Memory</span><b>{fmtBytes(app.memory?.used)}</b></div>
          </div>

          <section className="panel">
            <div className="panel-head" style={{ marginBottom: (storeInfo.measured || detail.mounts?.length) ? 12 : 0 }}>
              <div>
                <h2>Where it lives</h2>
                {serverEntry?.storage?.at && (
                  <span className="xs muted">Measured {fmtTime(serverEntry.storage.at)}</span>
                )}
              </div>
              {storeInfo.verdict ? (
                <span className={`verdict ${storeInfo.sameDisk ? 'same' : 'split'}`}>{storeInfo.verdict}</span>
              ) : (
                <span className="small muted">{storeInfo.measured ? 'Disk layout incomplete' : 'Not measured yet'}</span>
              )}
            </div>
            {(storeInfo.measured || detail.mounts?.length > 0) && (() => {
              const mountBySource = new Map((detail.mounts || []).map((m) => [m.source, m]));
              const rows = storeInfo.measured
                ? [...storeInfo.imageParts, ...storeInfo.layerParts, ...storeInfo.dataParts]
                : [];
              return (
                <div className="p3-table-scroll">
                  <table className="data">
                    <thead>
                      <tr>
                        <th>Part</th>
                        <th>Disk</th>
                        <th>In the container</th>
                        <th>Path / Image</th>
                        <th>Shared by</th>
                        <th className="r">Size</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((p, i) => {
                        const mount = p.kind === 'data' ? mountBySource.get(p.source) : null;
                        return (
                          <tr key={`${p.kind}-${p.source || i}`}>
                            <td>
                              <span className="pill">
                                {p.kind === 'image' ? 'Image' : p.kind === 'layer' ? 'Layer' : p.type === 'volume' ? 'Volume' : 'Folder'}
                              </span>
                              {mount?.readOnly && <span className="pill" style={{ marginLeft: 5 }}>RO</span>}
                            </td>
                            <td className="mono small">{p.diskLabel || DASH}</td>
                            <td className="mono small break-all">{mount?.target || DASH}</td>
                            <td className="mono small break-all">{p.source || (p.kind === 'layer' ? 'Container writable layer' : DASH)}</td>
                            <td className="small">
                              {p.sharedWith?.length ? (
                                <span className="shared-inline" style={{ marginTop: 0 }}>
                                  {p.sharedWith.map((u, idx) => (
                                    <React.Fragment key={u}>
                                      {idx > 0 && ', '}
                                      {knownContainers.has(u) ? (
                                        <a href={`/docker/${encHost}/${encodeURIComponent(u)}`} onClick={go(`/docker/${encHost}/${encodeURIComponent(u)}`)}>
                                          {u}
                                        </a>
                                      ) : (
                                        <span className="muted">{u} (removed)</span>
                                      )}
                                    </React.Fragment>
                                  ))}
                                </span>
                              ) : <span className="muted">Only {name}</span>}
                            </td>
                            <td className="r mono">{isNum(p.bytes) ? fmtBytes(p.bytes) : DASH}</td>
                          </tr>
                        );
                      })}
                      {!storeInfo.measured && (detail.mounts || []).map((m) => (
                        <tr key={`mount-${m.target}`}>
                          <td>
                            <span className="pill">{m.type === 'volume' ? 'Volume' : 'Folder'}</span>
                            {m.readOnly && <span className="pill" style={{ marginLeft: 5 }}>RO</span>}
                          </td>
                          <td className="mono small">{DASH}</td>
                          <td className="mono small break-all">{m.target}</td>
                          <td className="mono small break-all">{orDash(m.source)}</td>
                          <td className="small muted">{DASH}</td>
                          <td className="r mono">{DASH}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              );
            })()}
            {storeInfo.unknownDiskParts.length > 0 && (
              <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px dashed var(--rule-strong)' }}>
                <div className="segbar-title" style={{ marginBottom: 6 }}>Disk not known</div>
                <div className="small muted">
                  {storeInfo.unknownDiskParts.map((p, i) => (
                    <div key={`unk-${p.source}-${i}`} className="mono break-all">
                      {p.source} · {isNum(p.bytes) ? fmtBytes(p.bytes) : DASH}
                      {p.sharedWith?.length > 0 && (
                        <> · shared by {p.sharedWith.join(', ')}</>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
            {storeInfo.networkParts.length > 0 && (
              <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px dashed var(--rule-strong)' }}>
                <div className="segbar-title" style={{ marginBottom: 6 }}>Not on this server</div>
                <div className="small muted">
                  {storeInfo.networkParts.map((p, i) => {
                    const target = (detail.mounts || []).find((m) => m.source === p.source)?.target;
                    return (
                      <div key={`${p.source}-${i}`} className="mono break-all">
                        {p.source}{target ? ` → ${target}` : ''} · {isNum(p.bytes) ? fmtBytes(p.bytes) : DASH}
                        {p.sharedWith?.length > 0 && (
                          <> · shared by {p.sharedWith.join(', ')}</>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </section>

          <div className="panel">
            <div className="panel-title">Runtime &amp; network</div>
            <dl className="kv-list">
              <div><dt>Status</dt><dd><DockerStatus app={app} /></dd></div>
              <div><dt>Up</dt><dd>{app.status === 'stopped' ? DASH : fmtUptime(detail.uptime)}</dd></div>
              <div><dt>Memory limit</dt><dd className="mono small">{fmtBytes(app.memory?.total)}</dd></div>
              <div><dt>CPU</dt><dd className="mono small">{fmtCpu(app.cpu)}</dd></div>
              <div><dt>Version</dt><dd className="mono small">{orDash(app.tag)}</dd></div>
              <div><dt>Digest</dt><dd className="mono small" title={app.digest || undefined}>{app.digest ? shortDigest(app.digest) : DASH}</dd></div>
              <div><dt>Compose project</dt><dd>{hasMultiStack ? <a href={`${hostBasePath}/stacks/${encodeURIComponent(project)}`} onClick={go(`${hostBasePath}/stacks/${encodeURIComponent(project)}`)} style={{ color: 'var(--srv, var(--accent))', fontWeight: 600, textDecoration: 'none' }}>{project}</a> : orDash(project)}</dd></div>
              <div><dt>Compose service</dt><dd>{orDash(app.service)}</dd></div>
              <div><dt>Ports</dt><dd className="mono small">{app.ports?.length ? app.ports.map((p) => `${p.public} → ${p.private}`).join(', ') : DASH}</dd></div>
              <div><dt>Networks</dt><dd className="mono small">{detail.networks?.length ? detail.networks.map((n) => (n.ip ? `${n.name} (${n.ip})` : n.name)).join(', ') : DASH}</dd></div>
            </dl>
          </div>
        </div>
      )}

      <Modal
        open={Boolean(asking)}
        onClose={() => setAsking(null)}
        closeDisabled={busy}
        title={`${ASKS[asking]?.title} ${name}?`}
        subtitle={ASKS[asking]?.text}
        footer={(
          <>
            <button type="button" className="btn" disabled={busy} onClick={() => setAsking(null)}>Cancel</button>
            <button type="button" className={`btn primary ${asking === 'stop' ? 'danger' : ''}`} disabled={busy} onClick={() => power(asking)}>{busy ? <><Spinner size={14} /> Working…</> : ASKS[asking]?.title}</button>
          </>
        )}
      />
    </div>
  );
}
