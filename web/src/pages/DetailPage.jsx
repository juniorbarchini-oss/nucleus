import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, makeOpId } from '../lib/api.js';
import {
  DASH, appImageLabel, buildVariableChanges, fmtBytes, fmtBytesPair, fmtChartLabel, fmtCpu, fmtHealth, fmtRate, fmtTime, fmtUptime, isImageVar, isManageOnly, isNum, mergeAppWithOverview, orDash, pctOf, pctTone, shortDigest,
} from '../lib/format.js';
import { APP_NAME } from '../lib/brand.js';
import { canCheckUpdates, checkOneResult } from '../lib/hosts.js';
import { buildServerEntries, ociAppPath, ociReviewPath, resolveAppColor, serverBasePath } from '../lib/servers.js';
import { diskLabel, fmtMeasuredBytes, ociStorageBreakdown } from '../lib/storage.js';
import { AreaChart } from '../components/Charts.jsx';
import { ContainerConsole } from '../components/ContainerConsole.jsx';
import { Crumbs } from '../components/StorageUi.jsx';
import { Icon } from '../components/Icons.jsx';
import { Banner, EmptyState, Modal, Spinner } from '../components/Ui.jsx';

export function DetailPage({ server, vmid, overview, storage, user, navigate, onNotify, onRefreshOverview }) {
  const isAdmin = user?.role === 'admin';
  const apiBase = `/api/servers/${encodeURIComponent(server)}/apps/${vmid}`;
  const [tab, setTab] = useState('overview');
  const [detailApp, setDetailApp] = useState(null);
  const [detailMeta, setDetailMeta] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const overviewRef = useRef(overview);
  overviewRef.current = overview;

  // History
  const [range, setRange] = useState('day');
  const [history, setHistory] = useState(null);
  const [memScale, setMemScale] = useState('usage');

  // Variables (admin)
  const [vars, setVars] = useState(null);
  const [varsError, setVarsError] = useState('');
  const [revealed, setRevealed] = useState({});
  const [draftEnv, setDraftEnv] = useState({});
  const [removedKeys, setRemovedKeys] = useState([]);
  const [newKey, setNewKey] = useState('');
  const [newVal, setNewVal] = useState('');
  const [savingVars, setSavingVars] = useState(false);

  // Backups & Rollback (admin)
  const [backups, setBackups] = useState(null);
  const [backupsError, setBackupsError] = useState('');
  const [rollbackTarget, setRollbackTarget] = useState(null);
  const [confirmName, setConfirmName] = useState('');
  const [rollingBack, setRollingBack] = useState(false);

  // Power / Unlist / Delete
  const [powerBusy, setPowerBusy] = useState(false);
  const [unlistOpen, setUnlistOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleteConfirmName, setDeleteConfirmName] = useState('');
  const [deleteError, setDeleteError] = useState('');
  const [deleting, setDeleting] = useState(false);
  const deleteBtnRef = useRef(null);
  const deleteInFlightRef = useRef(null);
  const mountedRef = useRef(true);
  const currentServerRef = useRef(server);
  currentServerRef.current = server;
  const currentVmidRef = useRef(vmid);
  currentVmidRef.current = vmid;
  const appReqRef = useRef(0);
  const historyReqRef = useRef(0);
  const varsReqRef = useRef(0);
  const backupsReqRef = useRef(0);
  const checkReqRef = useRef(0);
  const [loadStatus, setLoadStatus] = useState(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [checkNotice, setCheckNotice] = useState(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      appReqRef.current += 1;
      historyReqRef.current += 1;
      varsReqRef.current += 1;
      backupsReqRef.current += 1;
      checkReqRef.current += 1;
    };
  }, []);

  const loadApp = useCallback(async () => {
    const reqId = ++appReqRef.current;
    setLoading(true);
    setError('');
    setLoadStatus(null);
    const pair = overviewRef.current?.sources?.proxmox?.[server];
    const baseline = {
      proxmoxAsOf: pair?.proxmox?.asOf ?? null,
      hostAsOf: pair?.host?.asOf ?? null,
    };
    try {
      const data = await api.get(apiBase);
      if (reqId !== appReqRef.current) return null;
      setDetailApp(data);
      setDetailMeta(baseline);
      return data;
    } catch (err) {
      if (reqId !== appReqRef.current) return null;
      setDetailApp(null);
      setDetailMeta(null);
      setLoadStatus(err.status ?? null);
      setError(err.message);
      return null;
    } finally {
      if (reqId === appReqRef.current) setLoading(false);
    }
  }, [apiBase, server]);

  const checkUpdates = async () => {
    if (hostDown) return;
    const reqServer = server;
    const reqVmid = vmid;
    const reqId = ++checkReqRef.current;
    setCheckingUpdates(true);
    setCheckNotice(null);
    try {
      const res = await api.post('/api/versions/check', { server: reqServer, vmid: reqVmid });
      const fresh = await loadApp();
      await onRefreshOverview?.();
      if (!mountedRef.current || currentServerRef.current !== reqServer || currentVmidRef.current !== reqVmid || reqId !== checkReqRef.current) return;
      const outcome = checkOneResult(res, fresh);
      if (outcome.kind === 'error') setCheckNotice({ tone: 'bad', text: outcome.message });
      else if (outcome.kind === 'up-to-date') setCheckNotice({ tone: 'good', text: outcome.message });
    } catch (err) {
      if (mountedRef.current && currentServerRef.current === reqServer && currentVmidRef.current === reqVmid && reqId === checkReqRef.current) {
        setCheckNotice({ tone: 'bad', text: err.message });
      }
    } finally {
      if (mountedRef.current && currentServerRef.current === reqServer && currentVmidRef.current === reqVmid && reqId === checkReqRef.current) {
        setCheckingUpdates(false);
      }
    }
  };

  const loadHistory = useCallback(async (r) => {
    const reqId = ++historyReqRef.current;
    try {
      const data = await api.get(`${apiBase}/history?range=${r}`);
      if (reqId !== historyReqRef.current) return;
      setHistory(data);
    } catch {
      if (reqId === historyReqRef.current) setHistory(null);
    }
  }, [apiBase]);

  const loadVars = useCallback(async () => {
    if (!isAdmin) return;
    const reqId = ++varsReqRef.current;
    setVarsError('');
    try {
      const data = await api.get(`${apiBase}/variables`);
      if (reqId !== varsReqRef.current) return;
      setVars(data);
      setDraftEnv({ ...(data.env || {}) });
      setRemovedKeys([]);
      setRevealed({});
    } catch (err) {
      if (reqId !== varsReqRef.current) return;
      setVarsError(err.message);
    }
  }, [apiBase, isAdmin]);

  const loadBackups = useCallback(async () => {
    if (!isAdmin) return;
    const reqId = ++backupsReqRef.current;
    setBackupsError('');
    try {
      const data = await api.get(`${apiBase}/backups`);
      if (reqId !== backupsReqRef.current) return;
      setBackups(data.backups || []);
    } catch (err) {
      if (reqId !== backupsReqRef.current) return;
      setBackupsError(err.message);
    }
  }, [apiBase, isAdmin]);

  useEffect(() => {
    setDetailApp(null);
    setDetailMeta(null);
    setHistory(null);
    setVars(null);
    setVarsError('');
    setBackups(null);
    setBackupsError('');
    setRollbackTarget(null);
    setConfirmName('');
    setUnlistOpen(false);
    setDeleteTarget(null);
    setDeleteConfirmName('');
    setDeleteError('');
    setDeleting(false);
    setPowerBusy(false);
    setCheckingUpdates(false);
    setCheckNotice(null);
    checkReqRef.current += 1;
    setTab('overview');
    deleteInFlightRef.current = null;
  }, [server, vmid]);

  const rawApp = useMemo(
    () => mergeAppWithOverview(detailApp, detailMeta, overview),
    [detailApp, detailMeta, overview],
  );
  const app = rawApp && rawApp.server === server && rawApp.vmid === vmid ? rawApp : null;
  const manageOnly = isManageOnly(app);
  const hasApp = Boolean(app);
  const liveOp = app?.operation || null;
  const srcPair = overview?.sources?.proxmox?.[server];
  const hostErr = srcPair?.host?.error;
  const hostDown = Boolean(hostErr);
  const hostReason = hostDown ? `Console helper is not answering: ${hostErr}` : '';
  const pveErr = srcPair?.proxmox?.error;
  const busyOp = Boolean(liveOp && !liveOp.outcome);
  const isRunning = app?.status === 'running';
  const canOpenDelete = Boolean(isAdmin && app?.listed && !isRunning && !busyOp && !deleting && !hostDown);

  useEffect(() => {
    if (!deleteTarget || deleteInFlightRef.current) return;
    if (!app || app.server !== deleteTarget.server || app.vmid !== deleteTarget.vmid) return;
    if (!app.listed || (app.uid ?? null) !== deleteTarget.uid) {
      setDeleteTarget(null);
      setDeleteConfirmName('');
      setDeleteError('');
      onNotify?.('This app changed while the dialog was open. Review it again before deleting.', 'warn');
    }
  }, [deleteTarget, app, onNotify]);

  useEffect(() => { loadApp(); }, [loadApp]);
  useEffect(() => { loadHistory(range); }, [loadHistory, range]);
  useEffect(() => {
    if (manageOnly && (tab === 'variables' || tab === 'backups')) {
      setTab('overview');
      return;
    }
    if (!hasApp) return;
    if (tab === 'variables' && !manageOnly) loadVars();
    if (tab === 'backups' && !manageOnly) loadBackups();
  }, [tab, manageOnly, hasApp, loadVars, loadBackups]);

  const doPower = async (action) => {
    if (hostDown) return;
    setPowerBusy(true);
    try {
      await api.post(`${apiBase}/power`, { action });
      onNotify?.(`Sent "${action}" to ${app?.name}.`, 'good');
      await loadApp();
      await onRefreshOverview?.();
    } catch (err) {
      onNotify?.(err.message, 'bad');
    } finally {
      setPowerBusy(false);
    }
  };

  const submitVars = async () => {
    if (!vars || hostDown) return;
    const { set: setObj, remove: removeList } = buildVariableChanges(vars, draftEnv, removedKeys);
    if (!Object.keys(setObj).length && !removeList.length) {
      onNotify?.('No variable changes to apply.', 'warn');
      return;
    }
    setSavingVars(true);
    try {
      const id = makeOpId();
      await api.post(`${apiBase}/variables`, {
        id,
        revision: vars.revision,
        set: setObj,
        remove: removeList,
      });
      onNotify?.('Variable update started.', 'good');
      navigate(`/operations/${id}`);
    } catch (err) {
      onNotify?.(err.message, 'bad');
    } finally {
      setSavingVars(false);
    }
  };

  const addDraftVar = (e) => {
    e.preventDefault();
    const k = newKey.trim();
    if (!k) return;
    setDraftEnv((d) => ({ ...d, [k]: newVal }));
    setRemovedKeys((r) => r.filter((x) => x !== k));
    setRevealed((rev) => ({ ...rev, [k]: true }));
    setNewKey('');
    setNewVal('');
  };

  const submitRollback = async () => {
    if (!rollbackTarget || confirmName !== app?.name || hostDown) return;
    setRollingBack(true);
    try {
      const id = makeOpId();
      await api.post(`${apiBase}/rollback`, {
        id,
        volid: rollbackTarget.volid,
        confirm: confirmName,
      });
      setRollbackTarget(null);
      setConfirmName('');
      onNotify?.('Rollback started.', 'good');
      navigate(`/operations/${id}`);
    } catch (err) {
      onNotify?.(err.message, 'bad');
    } finally {
      setRollingBack(false);
    }
  };

  const doUnlist = async () => {
    if (hostDown) return;
    try {
      await api.del(`${apiBase}/enroll`);
      setUnlistOpen(false);
      onNotify?.(`${app?.name} removed from ${APP_NAME} management. The container was not touched.`, 'good');
      await onRefreshOverview?.();
      navigate('/');
    } catch (err) {
      onNotify?.(err.message, 'bad');
    }
  };

  const openDeleteDialog = () => {
    if (!canOpenDelete || !app) return;
    setDeleteConfirmName('');
    setDeleteError('');
    setDeleteTarget({
      server: app.server,
      vmid: app.vmid,
      uid: app.uid ?? null,
      name: app.name,
      backup_storage: app.backup_storage ?? null,
    });
  };

  const closeDeleteDialog = useCallback(() => {
    if (deleteInFlightRef.current) return;
    setDeleteTarget(null);
    setDeleteConfirmName('');
    setDeleteError('');
  }, []);

  const submitDelete = async (e) => {
    e?.preventDefault?.();
    if (
      deleteInFlightRef.current
      || !deleteTarget
      || !app
      || app.server !== deleteTarget.server
      || app.vmid !== deleteTarget.vmid
      || deleteConfirmName !== deleteTarget.name
      || app.status === 'running'
      || busyOp
      || hostDown
    ) {
      return;
    }
    const reqToken = {};
    deleteInFlightRef.current = reqToken;
    const { server: reqServer, vmid: reqVmid, uid: reqUid, name: reqName } = deleteTarget;
    setDeleting(true);
    setDeleteError('');
    try {
      const id = makeOpId();
      const res = await api.post(`/api/servers/${encodeURIComponent(reqServer)}/apps/${reqVmid}/delete`, {
        id,
        uid: reqUid,
        confirm: deleteConfirmName,
      });
      const opId = res?.operation || id;
      if (!mountedRef.current || currentServerRef.current !== reqServer || currentVmidRef.current !== reqVmid || deleteInFlightRef.current !== reqToken) return;
      setDeleteTarget(null);
      setDeleteConfirmName('');
      onNotify?.(`Deletion started for ${reqName}.`, 'warn');
      navigate(`/operations/${opId}`);
    } catch (err) {
      if (!mountedRef.current || currentServerRef.current !== reqServer || currentVmidRef.current !== reqVmid || deleteInFlightRef.current !== reqToken) return;
      setDeleteError(err.message);
    } finally {
      if (deleteInFlightRef.current === reqToken) {
        deleteInFlightRef.current = null;
        if (mountedRef.current && currentServerRef.current === reqServer && currentVmidRef.current === reqVmid) setDeleting(false);
      }
    }
  };

  const serverEntry = buildServerEntries(overview, storage).find((e) => e.id === `proxmox/${server}`) || null;
  const serverName = serverEntry?.name || (overview?.servers || []).find((s) => s.id === server)?.name || server;
  const ociStore = useMemo(() => ociStorageBreakdown(serverEntry?.storage, vmid), [serverEntry?.storage, vmid]);
  const appColor = useMemo(
    () => resolveAppColor(serverEntry, { kind: 'oci', vmid }, 'var(--srv, var(--accent))'),
    [serverEntry, vmid],
  );
  const pveBasePath = serverEntry?.path || serverBasePath('proxmox', server);
  const baseCrumbs = serverName
    ? [
      { label: 'Servers', to: '/' },
      { label: serverName, to: pveBasePath },
      { label: 'OCI containers', to: `${pveBasePath}/apps` },
      { label: app?.name || String(vmid) },
    ]
    : [{ label: 'Servers', to: '/' }, { label: String(vmid) }];

  if (error && !app && !loading) {
    const isNotFound = loadStatus === 404 || /no such app|not found/i.test(error);
    return (
      <div>
        <Crumbs items={baseCrumbs} navigate={navigate} />
        {isNotFound ? (
          <EmptyState
            icon={<Icon.Box />}
            title="App not found"
            message={`CT ${vmid} does not exist or may have been deleted. Check Activity if you recently removed it.`}
            action={(
              <div className="row" style={{ justifyContent: 'center' }}>
                <button type="button" className="btn primary" onClick={() => navigate(serverName ? `${pveBasePath}/apps` : '/')}>Back to Apps</button>
                <button type="button" className="btn" onClick={() => navigate('/operations')}>Activity</button>
              </div>
            )}
          />
        ) : (
          <Banner tone="bad" title="Could not load container" action={<button type="button" className="btn sm" onClick={loadApp}>Retry</button>}>
            {error}
          </Banner>
        )}
      </div>
    );
  }

  if (!app) {
    return (
      <div>
        <Crumbs items={baseCrumbs} navigate={navigate} />
        <div className="skeleton-card"><div className="skel h24" style={{ width: '40%' }} /><div className="skel h44" /></div>
      </div>
    );
  }

  const pts = history?.points || [];
  const chartRange = history?.range || range;
  const times = pts.map((p) => p.t);
  const labels = pts.length >= 2
    ? [
      fmtChartLabel(pts[0].t, chartRange),
      fmtChartLabel(pts[Math.floor(pts.length / 2)].t, chartRange),
      fmtChartLabel(pts[pts.length - 1].t, chartRange),
    ]
    : [];
  const memSeries = pts.map((p) => (isNum(p.memory) ? +(p.memory / 1024 ** 2).toFixed(2) : null));
  const memLimitMiB = isNum(app?.memory?.total) ? +(app.memory.total / 1024 ** 2).toFixed(1) : null;
  const cpuSeries = pts.map((p) => (isNum(p.cpu) ? +(p.cpu * 100).toFixed(2) : null));
  const netInSeries = pts.map((p) => (isNum(p.netIn) ? +(p.netIn / 1024).toFixed(2) : null));
  const netOutSeries = pts.map((p) => (isNum(p.netOut) ? +(p.netOut / 1024).toFixed(2) : null));
  const diskSeries = pts.map((p) => (isNum(p.disk) ? +(p.disk / 1024 ** 2).toFixed(1) : null));

  const tabs = [
    ['overview', 'Overview'],
    ['history', 'History'],
    ...(isAdmin && !manageOnly ? [['variables', 'Variables']] : []),
    ['disks', 'Disks & network'],
    ...(isAdmin && !manageOnly ? [['backups', 'Backups']] : []),
    ...(isAdmin ? [['console', 'Console']] : []),
  ];

  const relevantDiskIds = [...new Set([...(ociStore.systemDisks || []), ...(ociStore.dataDisks || [])])];

  return (
    <div data-slot={serverEntry?.slot ?? 0}>
      <Crumbs items={baseCrumbs} navigate={navigate} />

      <div className="page-head">
        <div>
          <div className="row" style={{ gap: 8 }}>
            <span className="eyebrow">OCI Container · {app.vmid}</span>
            {manageOnly && <span className="tag info">Manage only</span>}
          </div>
          <h1>{app.name}</h1>
          <p className="lede mono small">
            {app.listed && app.image ? app.image : appImageLabel(app)}
          </p>
        </div>
        <div className="page-actions">
          {liveOp && (
            <button type="button" className={`btn ${liveOp.outcome === 'needs-attention' ? 'danger' : 'warn'}`} onClick={() => navigate(`/operations/${liveOp.id}`)}>
              {liveOp.outcome ? `Operation: ${liveOp.outcome}` : `Live: ${liveOp.step}`}
            </button>
          )}
          {isAdmin && canCheckUpdates(app) && !busyOp && (
            <button type="button" className="btn" disabled={checkingUpdates || hostDown} title={hostReason || undefined} onClick={checkUpdates}>
              {checkingUpdates ? <><Spinner size={14} /> Checking…</> : <><Icon.Refresh /> Check this container</>}
            </button>
          )}
          {isAdmin && app.listed && !manageOnly && app.allowed && !busyOp && app.update && (
            <button type="button" className="btn primary" disabled={hostDown} title={hostReason || undefined} onClick={() => navigate(ociReviewPath(server, app.vmid))}>
              {`Update to ${app.update.tag}`}
            </button>
          )}
          {isAdmin && app.listed && (
            <>
              {app.status === 'running' ? (
                <>
                  <button type="button" className="btn" disabled={powerBusy || busyOp || hostDown} title={hostReason || undefined} onClick={() => doPower('reboot')}>Reboot</button>
                  <button type="button" className="btn danger" disabled={powerBusy || busyOp || hostDown} title={hostReason || undefined} onClick={() => doPower('shutdown')}>Shutdown</button>
                </>
              ) : (
                <button type="button" className="btn primary" disabled={powerBusy || busyOp || hostDown} title={hostReason || undefined} onClick={() => doPower('start')}>Start</button>
              )}
            </>
          )}
        </div>
      </div>

      {(pveErr || hostErr) && (
        <Banner
          tone="warn"
          title={hostDown && !pveErr ? 'Console helper is not answering' : 'Partial or stale data'}
          action={<button type="button" className="btn sm" onClick={() => { onRefreshOverview?.(); loadApp(); }}>Retry</button>}
        >
          {[
            pveErr && `Proxmox: ${pveErr}`,
            hostErr && `Host helper: ${hostErr}. Power, terminal, updates, variables, rollbacks, and delete are disabled until it answers.`,
          ].filter(Boolean).join(' · ')}
        </Banner>
      )}

      {checkNotice && (
        <Banner tone={checkNotice.tone} title={checkNotice.tone === 'bad' ? 'Could not look for a new version' : checkNotice.text}>
          {checkNotice.tone === 'bad' ? checkNotice.text : null}
        </Banner>
      )}
      {app.update && !busyOp && (
        <Banner tone="info" title={`${app.update.tag} available`} />
      )}
      {app.checkError && checkNotice?.tone !== 'bad' && (
        <Banner tone="warn" title="Could not look for a new version">{app.checkError}</Banner>
      )}

      {!isAdmin && (
        <Banner tone="info">Viewing in read-only mode. Variables, backups, console, and power controls require an admin account.</Banner>
      )}

      {manageOnly && (
        <Banner tone="info" title="Manage only — no registry image">
          Added without a registry image. Power controls, terminal, usage charts, disks, and last backup are available. Updates, backup rollbacks, version checks, and environment variables are disabled.
        </Banner>
      )}

      <div className="tabs" role="tablist" aria-label="Container detail tabs">
        {tabs.map(([k, lbl]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>{lbl}</button>
        ))}
      </div>

      {tab === 'overview' && (
        <>
          <div className="p3-facts">
            <div className="p3-fact"><span>System (container)</span><b>{isNum(ociStore.systemBytes) ? fmtBytes(ociStore.systemBytes) : DASH}</b></div>
            <div className="p3-fact"><span>Data</span><b>{ociStore.measured && isNum(ociStore.dataBytes) ? fmtBytes(ociStore.dataBytes) : DASH}</b></div>
            <div className="p3-fact"><span>Total</span><b style={{ color: appColor }}>{fmtMeasuredBytes(ociStore.totalBytes, ociStore.hasUnknown)}</b></div>
            <div className="p3-fact"><span>CPU</span><b>{app.status === 'stopped' ? DASH : fmtCpu(app.cpu)}</b></div>
            <div className="p3-fact"><span>Memory</span><b>{fmtBytesPair(app.memory?.used, app.memory?.total)}</b></div>
          </div>

          <section className="panel page-measure" style={{ marginBottom: 16 }}>
            <div className="panel-head" style={{ marginBottom: ociStore.measured ? 12 : 0 }}>
              <h2>Where it lives</h2>
              {ociStore.verdict ? (
                <span className={`verdict ${ociStore.sameDisk ? 'same' : 'split'}`}>{ociStore.verdict}</span>
              ) : (
                <span className="small muted">Not measured yet</span>
              )}
            </div>
            {ociStore.measured && relevantDiskIds.length > 0 && (
              <div className="pbox-grid">
                {relevantDiskIds.map((diskId) => {
                  const dInfo = (serverEntry?.storage?.disks || []).find((d) => d.id === diskId);
                  const dName = diskLabel(serverEntry?.storage?.disks, diskId);
                  const sysHere = ociStore.systemParts.filter((p) => p.disk === diskId);
                  const dataHere = ociStore.dataParts.filter((p) => p.disk === diskId);
                  return (
                    <div key={diskId} className="pbox active">
                      <div className="pbox-head">
                        <a
                          href={serverName ? `${pveBasePath}/storage` : '/'}
                          className="pbox-name"
                          onClick={(e) => { e.preventDefault(); navigate(serverName ? `${pveBasePath}/storage` : '/'); }}
                        >
                          {dName}
                        </a>
                        {dInfo && (
                          <span className="pill">
                            {dInfo.drives?.every((dr) => dr.ssd) ? 'SSD' : 'HDD'} · {fmtBytes(dInfo.total)}
                          </span>
                        )}
                      </div>
                      {sysHere.map((p) => {
                        const sameApp = p.same !== undefined && p.same !== null ? (overview?.apps || []).find((a) => a.server === server && Number(a.vmid) === Number(p.same)) : null;
                        const sameUrl = p.same !== undefined && p.same !== null ? ociAppPath(server, p.same) : null;
                        return (
                          <div key={`sys-${p.key}`} className="pbox-part">
                            <div><strong>System</strong><small>Container root ({p.path || '/'})</small></div>
                            <span className="mono">
                              {sameUrl ? (
                                <a href={sameUrl} style={{ color: 'var(--srv, var(--accent))', textDecoration: 'none', fontWeight: 600 }} onClick={(e) => { e.preventDefault(); navigate(sameUrl); }}>
                                  Counted in {sameApp?.name || `CT ${p.same}`}
                                </a>
                              ) : (
                                <strong>{isNum(p.bytes) ? fmtBytes(p.bytes) : DASH}</strong>
                              )}
                            </span>
                          </div>
                        );
                      })}
                      {dataHere.map((p) => {
                        const sameApp = p.same !== undefined && p.same !== null ? (overview?.apps || []).find((a) => a.server === server && Number(a.vmid) === Number(p.same)) : null;
                        const sameUrl = p.same !== undefined && p.same !== null ? ociAppPath(server, p.same) : null;
                        return (
                          <div key={`data-${p.key}`} className="pbox-part">
                            <div><strong>Data</strong><small>{p.path || p.volume}</small></div>
                            <span className="mono">
                              {sameUrl ? (
                                <a href={sameUrl} style={{ color: 'var(--srv, var(--accent))', textDecoration: 'none', fontWeight: 600 }} onClick={(e) => { e.preventDefault(); navigate(sameUrl); }}>
                                  Counted in {sameApp?.name || `CT ${p.same}`}
                                </a>
                              ) : (
                                <strong>{isNum(p.bytes) ? fmtBytes(p.bytes) : DASH}</strong>
                              )}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <div className="panel page-measure">
            <dl className="kv-list">
              <div><dt>Status</dt><dd><span className={`status ${app.status === 'running' ? 'good' : 'off'}`}>{orDash(app.status)}</span></dd></div>
              <div><dt>IP address</dt><dd className="mono">{orDash(app.ip)}</dd></div>
              <div><dt>Version</dt><dd>{manageOnly ? <span className="tag info">Manage only</span> : <span className="mono">{orDash(app.tag)}</span>}</dd></div>
              <div><dt>Uptime</dt><dd className="mono">{fmtUptime(app.uptime)}</dd></div>
              <div><dt>Last backup</dt><dd className="small">{app.lastBackup ? fmtTime(app.lastBackup) : DASH}</dd></div>
            </dl>
          </div>

          {isAdmin && app.listed && (
            <div className="section">
              <div className="panel review-narrow">
                <div className="panel-title">Management</div>
                <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                  {manageOnly ? (
                    <span className="small muted">No registry image · Updates, rollbacks, and variables are disabled.</span>
                  ) : (
                    <span className="small muted">Digest: <span className="mono">{shortDigest(app.digest)}</span></span>
                  )}
                  <button type="button" className="btn sm" disabled={hostDown} title={hostReason || undefined} onClick={() => setUnlistOpen(true)}>
                    Stop managing
                  </button>
                </div>

                <div
                  className="row"
                  style={{
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 12,
                    marginTop: 14,
                    paddingTop: 14,
                    borderTop: '1px solid var(--rule)',
                  }}
                >
                  <div>
                    <div className="small" style={{ fontWeight: 600 }}>Delete app</div>
                    <div className="xs muted">
                      {hostDown
                        ? hostReason
                        : busyOp
                          ? 'Wait for the current operation to finish before deleting.'
                          : 'Erases the container and its disks after a protected backup.'}
                    </div>
                  </div>
                  <div className="row" style={{ gap: 8 }}>
                    {isRunning && !busyOp && !hostDown && <span className="xs muted">Turn it off first</span>}
                    <button
                      ref={deleteBtnRef}
                      type="button"
                      className="btn sm danger"
                      disabled={!canOpenDelete}
                      title={hostReason || undefined}
                      onClick={openDeleteDialog}
                    >
                      Delete app…
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {tab === 'history' && (
          <div className="section" style={{ marginTop: 0 }}>
            <div className="section-head">
              <h2>History</h2>
              <div className="seg" role="group" aria-label="Chart time range">
                {[['hour', '1h'], ['day', '24h'], ['week', '7d'], ['month', '30d']].map(([k, lbl]) => (
                  <button key={k} type="button" aria-pressed={range === k} onClick={() => setRange(k)}>{lbl}</button>
                ))}
              </div>
            </div>

            <div className="charts-grid">
              <div className="panel chart-card">
                <div className="chart-card-head">
                  <strong>Memory (MiB)</strong>
                  <div className="chart-scale-toggle" role="group" aria-label="Memory chart scale">
                    <button type="button" aria-pressed={memScale === 'usage'} onClick={() => setMemScale('usage')}>Usage</button>
                    <button type="button" aria-pressed={memScale === 'limit'} onClick={() => setMemScale('limit')}>vs Limit</button>
                  </div>
                </div>
                <AreaChart
                  series={[{ name: 'Memory', data: memSeries, color: 'var(--accent)' }]}
                  labels={labels}
                  times={times}
                  range={chartRange}
                  unit="M"
                  maxOverride={memScale === 'limit' ? memLimitMiB : null}
                  limitLine={memScale === 'limit' ? memLimitMiB : null}
                  limitLabel={isNum(memLimitMiB) ? `Limit ${memLimitMiB} MiB` : ''}
                />
                <span className="chart-note">Assigned limit: {isNum(memLimitMiB) ? `${memLimitMiB} MiB` : DASH}. Missing samples show as gaps.</span>
              </div>

              <div className="panel chart-card">
                <div className="chart-card-head">
                  <strong>CPU (%)</strong>
                  <span className="xs muted mono">{isNum(app.cores) ? `${app.cores} core(s)` : DASH}</span>
                </div>
                <AreaChart
                  series={[{ name: 'CPU', data: cpuSeries, color: 'var(--host)' }]}
                  labels={labels}
                  times={times}
                  range={chartRange}
                  unit="%"
                />
                <span className="chart-note">Current CPU: {fmtCpu(app.cpu)}</span>
              </div>

              <div className="panel chart-card">
                <div className="chart-card-head">
                  <strong>Network (KB/s)</strong>
                  <span className="chart-legend-inline">
                    <span><i style={{ background: 'var(--accent)' }} />In</span>
                    <span><i style={{ background: 'var(--info)' }} />Out</span>
                  </span>
                </div>
                <AreaChart
                  series={[
                    { name: 'In', data: netInSeries, color: 'var(--accent)' },
                    { name: 'Out', data: netOutSeries, color: 'var(--info)' },
                  ]}
                  labels={labels}
                  times={times}
                  range={chartRange}
                  unit="K"
                />
                <span className="chart-note">Now: ↓ {fmtRate(app.net?.in)} · ↑ {fmtRate(app.net?.out)}</span>
              </div>

              <div className="panel chart-card">
                <div className="chart-card-head">
                  <strong>Root disk (MiB)</strong>
                  <span className="xs muted">rootfs only</span>
                </div>
                <AreaChart
                  series={[{ name: 'Root disk', data: diskSeries, color: 'var(--good)' }]}
                  labels={labels}
                  times={times}
                  range={chartRange}
                  unit="M"
                />
                <span className="chart-note">Proxmox records disk history for the root filesystem only.</span>
              </div>
            </div>
          </div>
      )}

      {tab === 'variables' && isAdmin && !manageOnly && (
        <div className="panel panel-wide">
          <div className="panel-title">
            <span>Environment variables</span>
            <span className="mono xs">revision {vars?.revision || DASH}</span>
          </div>
          <p className="small muted" style={{ marginBottom: 14 }}>
            Values start hidden. Applying changes runs a safe update operation (stop, backup, snapshot, configure, start, health check). Variables from the image cannot be removed because the image puts them back; edit or add them with the same name to override their value.
          </p>

          {varsError && <Banner tone="bad">{varsError}</Banner>}
          {!vars && !varsError && <div className="skel h44" />}

          {vars && (
            <>
              <div className="table-wrap table-inline responsive-cards">
                <table className="t cards">
                  <thead>
                    <tr>
                      <th style={{ paddingLeft: 14 }}>Name</th>
                      <th>Origin</th>
                      <th>Value</th>
                      <th className="r" style={{ paddingRight: 14 }}>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(draftEnv).filter(([k]) => !removedKeys.includes(k)).map(([k, v]) => {
                      const isImg = isImageVar(vars, k);
                      const isRev = Boolean(revealed[k]);
                      return (
                        <tr key={k} className="no-chk">
                          <td className="mono" style={{ paddingLeft: 14 }}>{k}</td>
                          <td data-label="Origin"><span className={`tag ${isImg ? '' : 'accent'}`}>{isImg ? 'image' : 'override'}</span></td>
                          <td data-label="Value">
                            <div className="env-val">
                              {isRev ? (
                                <input
                                  type="text"
                                  value={v}
                                  onChange={(e) => setDraftEnv((d) => ({ ...d, [k]: e.target.value }))}
                                  style={{ fontFamily: 'var(--mono)', fontSize: 12.5, padding: '6px 10px', borderRadius: 8, border: '1px solid var(--rule-strong)', background: 'var(--field)', color: 'var(--ink)' }}
                                />
                              ) : (
                                <span className="env-masked mono">••••••••••••</span>
                              )}
                              <button type="button" className="secret-btn" onClick={() => setRevealed((r) => ({ ...r, [k]: !r[k] }))}>
                                {isRev ? <Icon.EyeOff /> : <Icon.Eye />} {isRev ? 'Hide' : 'Show'}
                              </button>
                            </div>
                          </td>
                          <td className="r actions-cell" style={{ paddingRight: 14 }}>
                            {isImg ? (
                              <span
                                className="xs muted"
                                style={{ whiteSpace: 'nowrap' }}
                                title="This variable comes from the image and cannot be removed. Edit or add it with the same name to override its value."
                              >
                                Kept by image
                              </span>
                            ) : (
                              <button type="button" className="btn sm danger" onClick={() => setRemovedKeys((r) => [...r, k])}>
                                Remove
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <form className="inline-form mt-16" onSubmit={addDraftVar}>
                <div className="field">
                  <label htmlFor="var-new-key">Name</label>
                  <input id="var-new-key" type="text" placeholder="VARIABLE_NAME" value={newKey} onChange={(e) => setNewKey(e.target.value)} className="mono" />
                </div>
                <div className="field">
                  <label htmlFor="var-new-val">Value</label>
                  <input id="var-new-val" type="password" placeholder="Value" value={newVal} onChange={(e) => setNewVal(e.target.value)} />
                </div>
                <button type="submit" className="btn sm"><Icon.Plus /> Add variable</button>
              </form>

              {removedKeys.length > 0 && (
                <p className="small muted mt-12">Pending removals: <span className="mono">{removedKeys.join(', ')}</span></p>
              )}

              <div className="confirm-bar">
                <span className="small muted">{hostDown ? hostReason : 'Changed values travel over stdin and are never written to logs.'}</span>
                <div className="row">
                  <button type="button" className="btn" disabled={hostDown} title={hostReason || undefined} onClick={loadVars}>Reset</button>
                  <button type="button" className="btn primary" disabled={savingVars || busyOp || hostDown} title={hostReason || undefined} onClick={submitVars}>
                    {savingVars ? <><Spinner size={14} /> Starting…</> : 'Apply changes'}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {tab === 'disks' && (
        <div className="card-grid">
          <div className="panel">
            <div className="panel-title">Network &amp; health</div>
            <dl className="kv-list">
              <div><dt>IP address</dt><dd className="mono">{orDash(app.ip)}</dd></div>
              <div><dt>MAC address</dt><dd className="mono">{orDash(app.mac)}</dd></div>
              <div><dt>Bridge</dt><dd className="mono">{orDash(app.bridge)}</dd></div>
              <div><dt>Gateway</dt><dd className="mono">{orDash(app.gateway)}</dd></div>
              <div><dt>Health check</dt><dd className="mono small">{fmtHealth(app.health)}</dd></div>
              <div><dt>Ephemeral paths</dt><dd className="mono small">{app.ephemeral?.length ? app.ephemeral.join(', ') : DASH}</dd></div>
            </dl>
          </div>

          <div className="panel">
            <div className="panel-title">Mounted disks</div>
            {Array.isArray(app.disks) && app.disks.length ? (
              <div className="table-wrap table-inline responsive-cards">
                <table className="t cards">
                  <thead>
                    <tr>
                      <th style={{ paddingLeft: 14 }}>Key</th>
                      <th>Path</th>
                      <th>Volume</th>
                      <th>Usage</th>
                      <th style={{ paddingRight: 14 }}>Backup</th>
                    </tr>
                  </thead>
                  <tbody>
                    {app.disks.map((d) => {
                      const p = pctOf(d.used, d.total);
                      const tone = pctTone(p);
                      return (
                        <tr key={d.key} className="no-chk">
                          <td className="mono" style={{ paddingLeft: 14 }}>{d.key}</td>
                          <td data-label="Path" className="mono">{d.path}</td>
                          <td data-label="Volume" className="mono small muted break-all">{orDash(d.volume)}</td>
                          <td data-label="Usage" style={{ minWidth: 140 }}>
                            <div className="small mono">{fmtBytesPair(d.used, d.total)} ({isNum(p) ? `${Math.round(p)}%` : DASH})</div>
                            <div className={`meter-bar thin ${tone === 'bad' ? 'bad' : tone === 'warn' ? 'warn' : ''}`} style={{ marginTop: 4 }}>
                              <i style={{ width: `${isNum(p) ? Math.max(p > 0 ? 2 : 0, p) : 0}%` }} />
                            </div>
                          </td>
                          <td data-label="Backup" style={{ paddingRight: 14 }}>
                            <span className={`tag ${d.backup ? 'good' : 'warn'}`}>{d.backup ? 'Included' : 'Excluded'}</span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="muted small">Disk usage unavailable ({app.status === 'stopped' ? 'container is stopped' : DASH}).</p>
            )}
          </div>
        </div>
      )}

      {tab === 'backups' && isAdmin && !manageOnly && (
        <div className="panel panel-wide">
          <div className="panel-title">Verified backups</div>
          <Banner tone="warn" title="Rolling back restores DATA too">
            A manual rollback replaces the container root filesystem and its mounted data disks with the chosen backup. Anything written after that backup time will be replaced (a fresh safety backup is taken first).
          </Banner>
          {backupsError && <Banner tone="bad">{backupsError}</Banner>}
          {!backups && !backupsError && <div className="skel h44" />}
          {backups && backups.length === 0 && (
            <EmptyState title="No console backups yet" message={`Backups created by ${APP_NAME} updates and variable changes will appear here.`} />
          )}
          {backups && backups.length > 0 && (
            <div className="table-wrap table-inline responsive-cards">
              <table className="t cards">
                <thead>
                  <tr>
                    <th style={{ paddingLeft: 14 }}>Time</th>
                    <th>Version</th>
                    <th>Backup ID</th>
                    <th>Digest</th>
                    <th className="r" style={{ paddingRight: 14 }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {backups.map((b) => (
                    <tr key={b.volid} className="no-chk">
                      <td style={{ paddingLeft: 14 }}>{fmtTime(b.time)}</td>
                      <td data-label="Version" className="mono">{orDash(b.tag)}</td>
                      <td data-label="Backup ID" className="mono small break-all">{b.volid}</td>
                      <td data-label="Digest" className="mono small muted">{shortDigest(b.digest)}</td>
                      <td className="r actions-cell" style={{ paddingRight: 14 }}>
                        <button
                          type="button"
                          className="btn sm danger"
                          disabled={busyOp || hostDown}
                          title={hostReason || undefined}
                          onClick={() => { setRollbackTarget(b); setConfirmName(''); }}
                        >
                          Rollback
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === 'console' && isAdmin && (
        <ContainerConsole
          server={server}
          vmid={app.vmid}
          appName={app.name}
          disabled={busyOp || Boolean(pveErr) || hostDown}
          reason={hostDown ? `${hostReason}. Terminal access is disabled until it answers.` : undefined}
        />
      )}

      <Modal
        open={Boolean(rollbackTarget)}
        onClose={() => setRollbackTarget(null)}
        title={`Roll back ${app.name}?`}
        subtitle="This operation restores both the app version and its DATA volumes from the selected backup."
        footer={
          <>
            <button type="button" className="btn" onClick={() => setRollbackTarget(null)}>Cancel</button>
            <button
              type="button"
              className="btn danger primary"
              disabled={confirmName !== app.name || rollingBack || hostDown}
              title={hostReason || undefined}
              onClick={submitRollback}
            >
              {rollingBack ? 'Starting rollback…' : 'Rollback app & data'}
            </button>
          </>
        }
      >
        {hostDown && (
          <Banner tone="warn" title="Console helper is not answering">
            {hostErr}. Rollback cannot start until the helper answers again.
          </Banner>
        )}
        <Banner tone="bad" title="Data written since this backup will be replaced">
          Backup time: <strong>{fmtTime(rollbackTarget?.time)}</strong> · Version: <strong className="mono">{orDash(rollbackTarget?.tag)}</strong>. A fresh backup is taken before overwriting.
        </Banner>
        <div className="field">
          <label htmlFor="rb-confirm">Type <span className="mono">{app.name}</span> to confirm</label>
          <input
            id="rb-confirm"
            type="text"
            value={confirmName}
            onChange={(e) => setConfirmName(e.target.value)}
            placeholder={app.name}
            autoComplete="off"
          />
        </div>
      </Modal>

      <Modal
        open={unlistOpen}
        onClose={() => setUnlistOpen(false)}
        title={`Stop managing ${app.name}?`}
        subtitle={`Removes this app from ${APP_NAME} management. The container and its data are not modified or stopped.`}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setUnlistOpen(false)}>Cancel</button>
            <button type="button" className="btn primary" disabled={hostDown} title={hostReason || undefined} onClick={doUnlist}>Stop managing</button>
          </>
        }
      >
        {hostDown && (
          <Banner tone="warn" title="Console helper is not answering">
            {hostErr}. Stopping management is disabled until the helper answers again.
          </Banner>
        )}
        <p className="small muted">You can import it again later from the Import page while it keeps its <span className="mono">oci</span> tag.</p>
      </Modal>

      <Modal
        open={Boolean(deleteTarget)}
        onClose={closeDeleteDialog}
        returnFocusRef={deleteBtnRef}
        closeDisabled={deleting}
        title={`Delete ${deleteTarget?.name || app.name}?`}
        subtitle={`Permanently deletes CT ${deleteTarget?.vmid ?? app.vmid} and its disks from Proxmox after taking a final protected backup.`}
        footer={
          <>
            <button type="button" className="btn" disabled={deleting} onClick={closeDeleteDialog}>Cancel</button>
            <button
              type="submit"
              form="delete-app-form"
              className="btn danger primary"
              disabled={!deleteTarget || deleteConfirmName !== deleteTarget.name || deleting || isRunning || busyOp || hostDown}
              title={hostReason || undefined}
            >
              {deleting ? 'Starting delete…' : 'Delete'}
            </button>
          </>
        }
      >
        <form id="delete-app-form" className="field-stack" onSubmit={submitDelete}>
          <Banner tone="bad" title={`This cannot be undone from ${APP_NAME}`}>
            To get this app back later, you will need to restore the backup from Proxmox.
          </Banner>
          {hostDown && (
            <Banner tone="warn" title="Console helper is not answering">
              {hostErr}. Deleting this app is disabled until the helper answers again.
            </Banner>
          )}

          {isRunning && (
            <Banner tone="warn" title="Turn it off first">
              This container is running again. Shut it down before deleting it.
            </Banner>
          )}
          {busyOp && (
            <Banner tone="warn" title="Operation in progress">
              Wait for the running operation to finish before deleting this container.
            </Banner>
          )}
          {deleteError && <Banner tone="bad">{deleteError}</Banner>}

          <div className="small">
            <strong>What will be deleted:</strong>
            <ul style={{ margin: '6px 0 0 18px', display: 'flex', flexDirection: 'column', gap: 4 }}>
              <li>Container <span className="mono">{deleteTarget?.name || app.name}</span> (<span className="mono">CT {deleteTarget?.vmid ?? app.vmid}</span>)</li>
              {Array.isArray(app.disks) && app.disks.length > 0 ? (
                app.disks.map((d) => (
                  <li key={d.key}>
                    Disk <span className="mono">{d.path}</span> ({d.key}) — <span className="mono">{isNum(d.total) ? fmtBytes(d.total) : fmtBytes(d.used)}</span>
                  </li>
                ))
              ) : (
                <li>All attached container disks</li>
              )}
            </ul>
          </div>

          <div className="small">
            <strong>What stays:</strong>
            <ul style={{ margin: '6px 0 0 18px', display: 'flex', flexDirection: 'column', gap: 4 }}>
              <li>A final protected backup of all disks in <strong className={app.backup_storage || deleteTarget?.backup_storage ? 'mono' : undefined}>{app.backup_storage || deleteTarget?.backup_storage || 'the backup storage'}</strong>, taken before deletion</li>
              <li>All previous backups</li>
            </ul>
          </div>

          <p className="xs muted">
            If the container has snapshots, nothing is deleted; delete them in Proxmox first.
          </p>

          <p className="xs muted">
            <strong>Stop managing</strong> only removes this app from {APP_NAME} and keeps the container and its disks untouched. <strong>Delete</strong> erases them after the protected backup.
          </p>

          <div className="field">
            <label htmlFor="del-confirm">Type <span className="mono">{deleteTarget?.name || app.name}</span> to confirm</label>
            <input
              id="del-confirm"
              data-autofocus
              type="text"
              value={deleteConfirmName}
              onChange={(e) => setDeleteConfirmName(e.target.value)}
              placeholder={deleteTarget?.name || app.name}
              autoComplete="off"
              spellCheck={false}
              disabled={deleting || hostDown}
            />
          </div>
        </form>
      </Modal>
    </div>
  );
}
