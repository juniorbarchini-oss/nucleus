import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api.js';
import { DASH, fmtBytes, fmtClock, fmtCpu, fmtOpKind, fmtTime, fmtUptime, isNum, pctOf } from '../lib/format.js';
import { buildServerEntries, nextSlowExpiryMs, serverBasePath } from '../lib/servers.js';
import { findSystemForDockerHost, opBelongsToServer, systemsForProxmox } from '../lib/systems.js';
import { Crumbs, ServerGlyph, StatusDot, TriBar } from '../components/StorageUi.jsx';
import { DockerSystemCard } from '../components/SystemUi.jsx';
import { Icon } from '../components/Icons.jsx';
import { Banner, EmptyState } from '../components/Ui.jsx';

export function ServerPage({ id, overview, overviewError, onRefreshOverview, storage, version, user, onNotify, navigate }) {
  const isAdmin = user?.role === 'admin';
  const [ops, setOps] = useState(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    setNowMs(Date.now());
    const remain = nextSlowExpiryMs(overview, Date.now());
    if (remain === null) return undefined;
    const t = setTimeout(() => setNowMs(Date.now()), Math.max(250, remain + 250));
    return () => clearTimeout(t);
  }, [overview, nowMs]);

  const entry = useMemo(() => buildServerEntries(overview, storage, nowMs).find((e) => e.id === id) || null, [overview, storage, id, nowMs]);
  const fallbackLabel = id.startsWith('proxmox/') ? id.slice(8) : id.replace(/^docker\//, '');

  useEffect(() => {
    let alive = true;
    api.get('/api/operations')
      .then((res) => { if (alive) setOps(res.operations || []); })
      .catch(() => { if (alive) setOps([]); });
    return () => { alive = false; };
  }, [id]);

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
        <EmptyState
          title="Server not found"
          message={`There is no connected server matching "${id}".`}
          action={<button type="button" className="btn primary" onClick={() => navigate('/')}>Back to Servers</button>}
        />
      </div>
    );
  }

  const memPct = pctOf(entry.memory?.used, entry.memory?.total);
  const diskUsed = entry.storage?.used ?? (entry.storages.length ? entry.storages.reduce((a, d) => a + (isNum(d.used) ? d.used : 0), 0) : null);
  const diskTotal = entry.storage?.total ?? (entry.storages.length ? entry.storages.reduce((a, d) => a + (isNum(d.total) ? d.total : 0), 0) : null);
  const diskPct = pctOf(diskUsed, diskTotal);
  const issueCount = entry.problems.filter((p) => p.severity === 'bad').length;
  let statusTone = 'good';
  let statusText = 'Online';
  if (entry.offline) {
    statusTone = 'bad';
    statusText = 'Offline';
  } else if (entry.late) {
    statusTone = 'warn';
    statusText = 'Slow to answer';
  } else if (issueCount > 0) {
    statusTone = 'bad';
    statusText = `${issueCount} issue${issueCount === 1 ? '' : 's'}`;
  }

  const hostSystem = entry.kind === 'docker' ? findSystemForDockerHost(overview?.systems, entry.name) : null;
  const pveDebianSystems = entry.kind === 'oci' ? systemsForProxmox(overview?.systems, entry.serverId) : [];
  const appsTitle = entry.kind === 'oci' ? (pveDebianSystems.length ? 'Containers' : 'OCI containers') : 'Docker';
  const appLabel = entry.kind === 'oci' ? 'OCI' : 'Docker';
  const totalUpd = entry.updates + entry.manualUpdates;
  const debianUpd = pveDebianSystems.filter((s) => Number(s.waiting || 0) > 0 || s.broken).length;
  const serverOps = (ops || []).filter((op) => opBelongsToServer(op, entry));
  const lastOp = serverOps[0] || null;
  const basePath = entry.path || serverBasePath(entry.id);
  const go = (to) => (e) => { e.preventDefault(); navigate(to); };

  const machineStamp = entry.kind === 'docker' ? entry.machineAt : entry.asOf;
  const offlineStamp = machineStamp || entry.asOf;
  const storageDiskTime = entry.diskSource === 'storage' && entry.storageAt ? fmtTime(entry.storageAt) : null;
  let hostBannerText = entry.hostError;
  if (entry.hostError && !entry.offline) {
    if (entry.late) {
      hostBannerText = `${entry.hostError} Proxmox is also slow to answer, so CPU and RAM are from the last reading${entry.asOf ? ` (${fmtClock(entry.asOf).slice(0, 5)})` : ''}.`;
    } else if (storageDiskTime) {
      hostBannerText = `${entry.hostError} CPU and RAM from Proxmox remain current; disk totals are from Storage (${storageDiskTime}).`;
    } else {
      hostBannerText = `${entry.hostError} CPU, RAM, and disk figures from Proxmox remain current.`;
    }
  }

  return (
    <div data-slot={entry.slot} className="v2-enter">
      <Crumbs items={[{ label: 'Servers', to: '/' }, { label: entry.name }]} navigate={navigate} />

      {entry.offline && (
        <Banner tone="warn" title={offlineStamp ? `Showing last data from ${fmtTime(offlineStamp)}` : `${entry.name} is not answering`}>
          {entry.error}
        </Banner>
      )}
      {entry.late && (
        <Banner
          tone="warn"
          title={`Slow to answer${machineStamp ? ` — as of ${fmtClock(machineStamp).slice(0, 5)}` : entry.asOf ? ` — list as of ${fmtClock(entry.asOf).slice(0, 5)}` : ''}`}
        >
          {entry.error}{storageDiskTime ? ` Disk totals are from Storage (${storageDiskTime}).` : ''}
        </Banner>
      )}
      {entry.hostError && !entry.offline && (
        <Banner tone="warn" title={entry.hostLate ? 'Console helper slow to answer' : 'Console helper not answering'}>
          {hostBannerText}
        </Banner>
      )}

      <section className="p3-hero">
        <div style={{ display: 'flex', alignItems: 'center', gap: 18, minWidth: 0 }}>
          <span className="srv-ico lg"><ServerGlyph iconKey={entry.iconKey} /></span>
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <h1>{entry.name}</h1>
              <span className="status-inline"><StatusDot tone={statusTone} />{statusText}</span>
            </div>
            <p className="lede" style={{ marginTop: 4 }}>
              {entry.label}{entry.uptime !== null ? ` · up ${fmtUptime(entry.uptime)}` : ''}
            </p>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 28, flexWrap: 'wrap' }}>
          <div className="p3-kpi"><span>CPU</span><b className="srv">{fmtCpu(entry.cpu)}</b></div>
          <div className="p3-kpi"><span>RAM</span><b>{isNum(memPct) ? `${Math.round(memPct)}%` : DASH}</b></div>
          <div className="p3-kpi">
            <span>Disk</span>
            <b>{isNum(diskPct) ? `${Math.round(diskPct)}%` : DASH}</b>
            {storageDiskTime && <small className="xs muted" title={`From Storage, measured ${storageDiskTime}`}>Storage {fmtClock(entry.storageAt).slice(0, 5)}</small>}
          </div>
        </div>
      </section>

      <div className="p3-portals">
        <a className="p3-portal" href={`${basePath}/storage`} onClick={go(`${basePath}/storage`)}>
          <div className="p3-portal-head">
            <span className="segbar-title" style={{ color: 'var(--srv)' }}>Storage</span>
            <span className="p3-portal-ico"><Icon.HardDrive /></span>
          </div>
          <div className="p3-portal-num">
            {isNum(diskUsed) ? fmtBytes(diskUsed) : DASH}
            {isNum(diskTotal) && <sub>/ {fmtBytes(diskTotal)}</sub>}
          </div>
          <p className="muted">
            {entry.storage ? (
              <>
                {entry.storage.disks?.length || 0} disk{entry.storage.disks?.length === 1 ? '' : 's'} · {appLabel} uses{' '}
                <strong style={{ color: 'var(--ink)' }}>{isNum(entry.storage.apps) ? fmtBytes(entry.storage.apps) : DASH}</strong>
              </>
            ) : (
              'Disk breakdown not measured yet.'
            )}
          </p>
          <TriBar
            appBytes={entry.storage?.apps ?? null}
            otherBytes={entry.storage?.other ?? (isNum(diskUsed) ? diskUsed : null)}
            totalBytes={entry.storage?.total ?? diskTotal}
            label={appLabel}
            compact
            showLegend={false}
          />
          <div className="p3-portal-foot"><span>Open Storage</span><span>→</span></div>
        </a>

        <a className="p3-portal" href={`${basePath}/apps`} onClick={go(`${basePath}/apps`)}>
          <div className="p3-portal-head">
            <span className="segbar-title" style={{ color: 'var(--srv)' }}>{appsTitle}</span>
            <span className="p3-portal-ico"><Icon.Containers /></span>
          </div>
          <div className="p3-portal-num">
            {entry.running}
            <sub>/ {entry.total} running</sub>
          </div>
          <p className="muted">
            {entry.kind === 'oci'
              ? `${entry.stopped} stopped${pveDebianSystems.length ? ` · ${pveDebianSystems.length} Debian` : ''}`
              : `${entry.stacks} stack${entry.stacks === 1 ? '' : 's'}`}
            {' · '}
            {totalUpd + debianUpd > 0 ? (
              <strong style={{ color: 'var(--warn)' }}>{totalUpd + debianUpd} update{totalUpd + debianUpd === 1 ? '' : 's'}</strong>
            ) : (
              'All up to date'
            )}
          </p>
          <div className="p3-portal-foot"><span>Open {appsTitle}</span><span>→</span></div>
        </a>

        <a className="p3-portal" href={`${basePath}/activity`} onClick={go(`${basePath}/activity`)}>
          <div className="p3-portal-head">
            <span className="segbar-title" style={{ color: 'var(--srv)' }}>Activity</span>
            <span className="p3-portal-ico"><Icon.Activity /></span>
          </div>
          <div className="p3-portal-num">
            {ops ? serverOps.length : DASH}
            <sub>operation{ops && serverOps.length === 1 ? '' : 's'}</sub>
          </div>
          <p className="muted">
            {lastOp ? (
              <>Last: <strong style={{ color: 'var(--ink)' }}>{lastOp.name || lastOp.id}</strong> · {fmtOpKind(lastOp.kind)}</>
            ) : ops ? (
              'No operations recorded yet.'
            ) : (
              'Loading activity…'
            )}
          </p>
          <div className="p3-portal-foot"><span>Open Activity</span><span>→</span></div>
        </a>
      </div>

      {hostSystem && (
        <div className="mt-16">
          <DockerSystemCard
            system={hostSystem}
            version={version}
            isAdmin={isAdmin}
            navigate={navigate}
            onNotify={onNotify}
            onRefresh={onRefreshOverview}
          />
        </div>
      )}
    </div>
  );
}
