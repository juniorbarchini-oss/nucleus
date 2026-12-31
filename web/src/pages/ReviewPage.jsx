import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, makeOpId } from '../lib/api.js';
import { DASH, isManageOnly, orDash, shortDigest } from '../lib/format.js';
import { ociAppPath, serverBasePath } from '../lib/servers.js';
import { Icon } from '../components/Icons.jsx';
import { Banner, Spinner, Working } from '../components/Ui.jsx';

export function ReviewPage({ server, vmid, overview, user, navigate, onNotify }) {
  const isAdmin = user?.role === 'admin';
  const basePath = serverBasePath('proxmox', server);
  const appUrl = ociAppPath(server, vmid);
  const apiBase = `/api/servers/${encodeURIComponent(server)}/apps/${vmid}`;
  const serverName = (overview?.servers || []).find((s) => s.id === server)?.name || server;
  const [app, setApp] = useState(null);
  const [tags, setTags] = useState([]);
  const [selectedTag, setSelectedTag] = useState('');
  const [check, setCheck] = useState(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [checkError, setCheckError] = useState('');
  const [starting, setStarting] = useState(false);
  const [waitStart, setWaitStart] = useState(() => Date.now());
  const loadReqRef = useRef(0);
  const checkReqRef = useRef(0);

  const load = useCallback(async () => {
    const reqId = ++loadReqRef.current;
    checkReqRef.current += 1;
    setTags([]);
    setSelectedTag('');
    setCheck(null);
    setChecking(false);
    setLoadError('');
    setCheckError('');
    setStarting(false);
    setLoading(true);
    setWaitStart(Date.now());
    try {
      const a = await api.get(apiBase);
      if (reqId !== loadReqRef.current) return;
      setApp(a);
      if (!isAdmin || !a.listed || isManageOnly(a)) return;
      const t = await api.get(`${apiBase}/tags`);
      if (reqId !== loadReqRef.current) return;
      const list = t?.tags || [];
      setTags(list);
      const initial = a.update?.tag || list[0] || a.tag || '';
      setSelectedTag(initial);
    } catch (err) {
      if (reqId === loadReqRef.current) setLoadError(err.message);
    } finally {
      if (reqId === loadReqRef.current) setLoading(false);
    }
  }, [apiBase, isAdmin]);

  useEffect(() => {
    setApp(null);
    load();
    return () => {
      loadReqRef.current += 1;
      checkReqRef.current += 1;
    };
  }, [load]);

  const currentApp = app && app.server === server && app.vmid === vmid ? app : null;

  const runCheck = useCallback(async (tag) => {
    if (!tag || !isAdmin || !currentApp?.listed || isManageOnly(currentApp)) return;
    const reqId = ++checkReqRef.current;
    setChecking(true);
    setWaitStart(Date.now());
    setCheckError('');
    setCheck(null);
    try {
      const res = await api.get(`${apiBase}/check?tag=${encodeURIComponent(tag)}`);
      if (reqId !== checkReqRef.current) return;
      setCheck(res);
    } catch (err) {
      if (reqId !== checkReqRef.current) return;
      setCheckError(err.message);
    } finally {
      if (reqId === checkReqRef.current) setChecking(false);
    }
  }, [apiBase, isAdmin, currentApp]);

  useEffect(() => {
    if (selectedTag && isAdmin && currentApp?.listed && !isManageOnly(currentApp)) runCheck(selectedTag);
  }, [selectedTag, isAdmin, currentApp, runCheck]);

  const activeCheck = check && selectedTag && check.tag === selectedTag ? check : null;
  const problems = activeCheck?.problems || [];
  const blocked = problems.length > 0;
  const canUpdate = Boolean(currentApp && activeCheck && !blocked && activeCheck.update && !checking && !starting);

  const changeTag = (nextTag) => {
    setCheck(null);
    setCheckError('');
    setChecking(true);
    setWaitStart(Date.now());
    setSelectedTag(nextTag);
  };

  const startUpdate = async () => {
    if (!canUpdate) return;
    setStarting(true);
    try {
      const id = makeOpId();
      await api.post('/api/queue', {
        items: [{ id, server, vmid, tag: activeCheck.tag, digest: activeCheck.digest }],
      });
      onNotify?.(`Started update for ${currentApp.name}.`, 'good');
      navigate(`/operations/${id}`);
    } catch (err) {
      onNotify?.(err.message, 'bad');
    } finally {
      setStarting(false);
    }
  };

  if (!isAdmin) {
    return (
      <div>
        <div className="crumb"><a href={appUrl} onClick={(e) => { e.preventDefault(); navigate(appUrl); }}>App</a> / Review</div>
        <Banner tone="info" title="Admin required">Only administrators can review and start updates.</Banner>
      </div>
    );
  }

  return (
    <div>
      <div className="crumb">
        <a href="/" onClick={(e) => { e.preventDefault(); navigate('/'); }}>Servers</a> /{' '}
        <a href={basePath} onClick={(e) => { e.preventDefault(); navigate(basePath); }}>{serverName}</a> /{' '}
        <a href={appUrl} onClick={(e) => { e.preventDefault(); navigate(appUrl); }}>{currentApp?.name || vmid}</a> / Review
      </div>

      <div className="page-head">
        <div>
          <span className="eyebrow">Update</span>
          <h1>{currentApp?.name || `CT ${vmid}`}</h1>
        </div>
      </div>

      {loadError && (
        <Banner tone="bad" title="Could not load versions" action={<button type="button" className="btn sm" onClick={load}>Retry</button>}>
          {loadError}
        </Banner>
      )}
      {checkError && (
        <Banner tone="bad" title="Preflight failed" action={<button type="button" className="btn sm" onClick={() => runCheck(selectedTag)}>Retry</button>}>
          {checkError}
        </Banner>
      )}
      {loading && !currentApp && !loadError && (
        <div className="panel review-narrow">
          <Working text="Finding the versions…" startedAt={waitStart} />
        </div>
      )}

      {currentApp && isManageOnly(currentApp) && (
        <Banner
          tone="info"
          title="Manage only — no registry image"
          action={<button type="button" className="btn sm" onClick={() => navigate(appUrl)}>Back to app</button>}
        >
          This app was added without a registry image, so version checks and updates are disabled. Power controls, console, charts, disks, and last backup remain available on the app page.
        </Banner>
      )}

      {currentApp && !currentApp.listed && (
        <Banner
          tone="info"
          title="App not imported yet"
          action={<button type="button" className="btn sm primary" onClick={() => navigate(`/adopt?server=${encodeURIComponent(server)}`)}>Import</button>}
        >
          Import this container with a registry image before reviewing or starting updates.
        </Banner>
      )}

      {currentApp && currentApp.listed && !isManageOnly(currentApp) && !loadError && (
        <>
          {!loading && !selectedTag ? (
            <Banner tone="info" title="No versions were found" action={<button type="button" className="btn sm" onClick={load}>Retry</button>}>
              No versions were found for this app in the registry.
            </Banner>
          ) : (
            <div className="panel review-narrow">
              {loading && !selectedTag ? (
                <Working text="Finding the versions…" startedAt={waitStart} />
              ) : (
                <div className="field" style={{ maxWidth: 340 }}>
                  <label htmlFor="target-tag">Version</label>
                  <div className="row">
                    <select id="target-tag" value={selectedTag} disabled={checking || starting || !tags.length} onChange={(e) => changeTag(e.target.value)} style={{ flex: 1 }}>
                      {tags.length ? tags.map((t) => <option key={t} value={t}>{t}</option>) : <option value={selectedTag}>{selectedTag || DASH}</option>}
                    </select>
                    <button type="button" className="btn sm" disabled={checking || starting || !selectedTag} onClick={() => runCheck(selectedTag)}>
                      {checking ? <Spinner size={13} /> : <Icon.Refresh />} Recheck
                    </button>
                  </div>
                </div>
              )}

              {selectedTag && (
                <div className="version-jump mt-16">
                  <div className="ver-box">
                    <span className="ver-lbl">Current</span>
                    <span className="ver-num">{orDash(currentApp.tag)}</span>
                    <span className="ver-sha">{shortDigest(currentApp.digest)}</span>
                  </div>
                  <span className="ver-arrow" aria-hidden="true">→</span>
                  <div className="ver-box new">
                    <span className="ver-lbl">New</span>
                    <span className="ver-num">{orDash(activeCheck?.tag || selectedTag)}</span>
                    <span className="ver-sha">{checking ? DASH : shortDigest(activeCheck?.digest)}</span>
                  </div>
                </div>
              )}

              {checking && (
                <Working text={`Checking ${selectedTag}…`} note="Checking the image and container data." startedAt={waitStart} />
              )}

              {activeCheck && !blocked && (
                <Banner tone={activeCheck.update ? 'good' : 'info'} title={activeCheck.update ? 'Ready to update' : 'Already up to date'}>
                  {activeCheck.update
                    ? 'It stops for a moment and is backed up first. If the new version does not start well, the console tries to go back to this one.'
                    : 'This version is the one installed.'}
                </Banner>
              )}

              {blocked && (
                <div className="blocker-box" role="alert">
                  <h3><Icon.Warn /> Cannot be updated from here</h3>
                  <ul>
                    {problems.map((p, idx) => (
                      <li key={`${p.code}-${idx}`}>
                        <strong className="mono">{p.code}</strong>: {p.message}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="confirm-bar">
                <span />
                <div className="row">
                  <button type="button" className="btn" onClick={() => navigate(appUrl)}>Cancel</button>
                  <button type="button" className="btn primary" disabled={!canUpdate} onClick={startUpdate}>
                    {starting ? <><Spinner size={14} /> Starting…</> : 'Update'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
