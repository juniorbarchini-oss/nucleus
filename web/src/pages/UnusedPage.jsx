import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import { DASH, fmtBytes, isNum } from '../lib/format.js';
import { buildServerEntries } from '../lib/servers.js';
import {
  MAX_IMAGES_PER_REMOVE,
  buildRemovePayload,
  combineUnusedHosts,
  groupImagesByHost,
  hostActiveOperation,
  imageDisplayName,
  isUncertainRemoveError,
  parseInventory,
  parseRemoveResult,
  shortImageId,
  sumImagesOwnBytes,
  volumeConfirmName,
} from '../lib/unused.js';
import { Icon } from '../components/Icons.jsx';
import { Banner, EmptyState, Modal, Spinner } from '../components/Ui.jsx';

export function UnusedPage({ overview, storage, onRefreshStorage, user, navigate, onNotify }) {
  const isAdmin = user?.role === 'admin';
  const dockerEntries = useMemo(
    () => buildServerEntries(overview, storage).filter((e) => e.kind === 'docker'),
    [overview, storage],
  );
  const entryByHost = useMemo(
    () => new Map(dockerEntries.map((e) => [e.name, e])),
    [dockerEntries],
  );
  const hostNamesKey = dockerEntries.map((e) => e.name).join('\0');

  const [resultsByHost, setResultsByHost] = useState({});
  const [loadingByHost, setLoadingByHost] = useState({});
  const [errorsByHost, setErrorsByHost] = useState({});
  const [selectedKeys, setSelectedKeys] = useState([]);

  // Confirmation modal state: { kind: 'images' | 'volumes', items: [...] } (frozen snapshot)
  const [confirmState, setConfirmState] = useState(null);
  const [confirmText, setConfirmText] = useState('');
  const [removing, setRemoving] = useState(false);
  const [resultBanner, setResultBanner] = useState(null);

  const turnsRef = useRef(new Map());
  const removeInFlightRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const scanHost = useCallback(async (host) => {
    if (!isAdmin || !host) return;
    const mine = (turnsRef.current.get(host) || 0) + 1;
    turnsRef.current.set(host, mine);
    setLoadingByHost((prev) => ({ ...prev, [host]: true }));
    setErrorsByHost((prev) => {
      if (!(host in prev)) return prev;
      const next = { ...prev };
      delete next[host];
      return next;
    });
    try {
      const res = parseInventory(await api.get(`/api/docker/hosts/${encodeURIComponent(host)}/unused`));
      if (!mountedRef.current || turnsRef.current.get(host) !== mine) return;
      setResultsByHost((prev) => ({ ...prev, [host]: res }));
      const validKeys = new Set([
        ...(res?.images || [])
          .filter((img) => !(Array.isArray(img.keeps) && img.keeps.length > 0))
          .map((img) => `${host}::${img.id}`),
      ]);
      setSelectedKeys((prev) => prev.filter((k) => !k.startsWith(`${host}::`) || validKeys.has(k)));
      onRefreshStorage?.(); // the number in the menu comes from there
    } catch (err) {
      if (!mountedRef.current || turnsRef.current.get(host) !== mine) return;
      setErrorsByHost((prev) => ({ ...prev, [host]: err.message || 'Could not check host.' }));
    } finally {
      if (mountedRef.current && turnsRef.current.get(host) === mine) {
        setLoadingByHost((prev) => ({ ...prev, [host]: false }));
      }
    }
  }, [isAdmin, onRefreshStorage]);

  const scanAll = useCallback(() => {
    if (!isAdmin) return;
    for (const e of dockerEntries) scanHost(e.name);
  }, [isAdmin, dockerEntries, scanHost]);

  useEffect(() => {
    if (!isAdmin) return;
    const hosts = hostNamesKey.split('\0').filter(Boolean);
    const active = new Set(hosts);
    // A host that was taken out: its pending answer and its confirmation are worth nothing.
    for (const [h, turn] of turnsRef.current) if (!active.has(h)) turnsRef.current.set(h, turn + 1);
    if (!removeInFlightRef.current) setConfirmState((prev) => (prev?.items.some((it) => !active.has(it.host)) ? null : prev));
    setResultsByHost((prev) => Object.fromEntries(Object.entries(prev).filter(([h]) => active.has(h))));
    setErrorsByHost((prev) => Object.fromEntries(Object.entries(prev).filter(([h]) => active.has(h))));
    setLoadingByHost((prev) => Object.fromEntries(Object.entries(prev).filter(([h]) => active.has(h))));
    setSelectedKeys((prev) => prev.filter((k) => active.has(k.split('::')[0])));
    for (const h of hosts) scanHost(h);
  }, [isAdmin, hostNamesKey, scanHost]);

  const { images, volumes } = useMemo(() => combineUnusedHosts(resultsByHost), [resultsByHost]);
  const anyLoading = Object.values(loadingByHost).some(Boolean);
  const failedHosts = useMemo(
    () => dockerEntries.filter((e) => Boolean(errorsByHost[e.name])).map((e) => ({ host: e.name, reason: errorsByHost[e.name] })),
    [dockerEntries, errorsByHost],
  );
  const isHostBusy = useCallback((host) => Boolean(hostActiveOperation(overview, host)), [overview]);

  const selectedImages = useMemo(
    () => images.filter((img) => selectedKeys.includes(img.rowKey)),
    [images, selectedKeys],
  );

  const countSelectedForHost = (host) => selectedKeys.filter((k) => k.startsWith(`${host}::`)).length;

  const togglePick = (img) => {
    if (removing || isHostBusy(img.host)) return;
    setSelectedKeys((prev) => {
      if (prev.includes(img.rowKey)) return prev.filter((k) => k !== img.rowKey);
      const hostCount = prev.filter((k) => k.startsWith(`${img.host}::`)).length;
      if (hostCount >= MAX_IMAGES_PER_REMOVE) return prev;
      return [...prev, img.rowKey];
    });
  };

  const openImagesConfirm = (items) => {
    if (removing || !items.length) return;
    setConfirmText('');
    setConfirmState({ kind: 'images', items: [...items] });
  };

  const openVolumeConfirm = (vol) => {
    if (removing || isHostBusy(vol.host)) return;
    setConfirmText('');
    setConfirmState({ kind: 'volumes', items: [vol] });
  };

  const closeConfirm = () => {
    if (removeInFlightRef.current) return;
    setConfirmState(null);
    setConfirmText('');
  };

  const requiredConfirmText = useMemo(() => {
    if (!confirmState || confirmState.kind !== 'volumes') return '';
    return volumeConfirmName(confirmState.items[0]);
  }, [confirmState]);

  const confirmBusyHost = useMemo(() => {
    if (!confirmState) return null;
    for (const it of confirmState.items) {
      if (isHostBusy(it.host)) return it.host;
    }
    return null;
  }, [confirmState, isHostBusy]);

  const confirmReady = useMemo(() => {
    if (!confirmState || removing || confirmBusyHost) return false;
    if (confirmState.kind === 'images') return confirmState.items.length > 0;
    return Boolean(requiredConfirmText) && confirmText === requiredConfirmText;
  }, [confirmState, removing, confirmBusyHost, requiredConfirmText, confirmText]);

  const confirmOwnTotal = useMemo(
    () => (confirmState?.kind === 'images' ? sumImagesOwnBytes(confirmState.items) : 0),
    [confirmState],
  );

  const submitRemove = async (e) => {
    e?.preventDefault?.();
    if (!confirmState || !confirmReady || removeInFlightRef.current) return;
    removeInFlightRef.current = true;
    setRemoving(true);
    setResultBanner(null);

    const { kind, items } = confirmState;
    const byHost = kind === 'images'
      ? groupImagesByHost(items)
      : new Map([[items[0].host, [items[0]]]]);

    const labelMap = new Map();
    for (const it of items) {
      if (kind === 'images') {
        const name = imageDisplayName(it);
        labelMap.set(`${it.host}::${it.id}`, it.tags?.length ? name : `${name} (${shortImageId(it.id)})`);
      } else {
        labelMap.set(`${it.host}::${it.name}`, it.name);
      }
    }

    const touchedHosts = [...byHost.keys()];
    const lines = [];
    let hasBad = false;
    let hasWarn = false;

    await Promise.all(touchedHosts.map(async (host) => {
      const hostItems = byHost.get(host);
      const payload = buildRemovePayload(kind, hostItems);
      try {
        const res = await api.post(`/api/docker/hosts/${encodeURIComponent(host)}/unused/remove`, payload);
        const parsed = parseRemoveResult(res);
        if (!parsed.ok) {
          hasWarn = true;
          lines.push({ host, tone: 'warn', text: 'Outcome unknown — checking again.' });
          return;
        }
        if (parsed.failed.length > 0) {
          if (parsed.removed.length > 0) hasWarn = true;
          else hasBad = true;
          const reasons = parsed.failed.map((f) => `${labelMap.get(`${host}::${f.id}`) || f.id}: ${f.error || 'Could not remove.'}`).join(' · ');
          lines.push({ host, tone: 'warn', text: `Removed ${parsed.removed.length}, could not remove ${parsed.failed.length}. ${reasons}` });
        } else {
          lines.push({ host, tone: 'good', text: `Removed ${parsed.removed.length}.` });
        }
      } catch (err) {
        if (isUncertainRemoveError(err)) {
          hasWarn = true;
          lines.push({ host, tone: 'warn', text: 'Outcome unknown — checking again.' });
        } else {
          hasBad = true;
          lines.push({ host, tone: 'bad', text: err.message });
        }
      }
    }));

    if (!mountedRef.current) return;
    const tone = hasBad && !hasWarn && lines.every((l) => l.tone === 'bad') ? 'bad' : (hasWarn || hasBad ? 'warn' : 'good');
    setResultBanner({ tone, lines });
    if (tone === 'good') onNotify?.('Removed selected items.', 'good');
    else onNotify?.('Finished with warnings.', 'warn');

    setConfirmState(null);
    setConfirmText('');
    if (kind === 'images') {
      const clearedHosts = new Set(touchedHosts);
      setSelectedKeys((prev) => prev.filter((k) => !clearedHosts.has(k.split('::')[0])));
    }
    removeInFlightRef.current = false;
    setRemoving(false);

    await Promise.all(touchedHosts.map((h) => scanHost(h)));
  };

  const go = (to) => (e) => { e.preventDefault(); navigate(to); };

  const allChecked = Boolean(overview && !anyLoading && dockerEntries.length > 0
    && dockerEntries.every((e) => resultsByHost[e.name] || errorsByHost[e.name]));
  const nothingFound = images.length === 0 && volumes.length === 0;

  return (
    <div className="v2-enter">
      <div className="page-head">
        <div>
          <span className="eyebrow">All servers</span>
          <h1>Unused</h1>
        </div>
        {isAdmin && (
          <div className="page-actions">
            <button type="button" className="btn" disabled={anyLoading || removing} onClick={scanAll}>
              {anyLoading ? <><Spinner size={14} /> Checking…</> : <><Icon.Refresh /> Check again</>}
            </button>
          </div>
        )}
      </div>

      {!isAdmin && (
        <Banner tone="info" title="Read-only access">
          You are signed in as a viewer. Checking and removing unused items requires an administrator account.
        </Banner>
      )}

      {isAdmin && failedHosts.map((fh) => (
        <Banner
          key={fh.host}
          tone="warn"
          title={`Could not check ${fh.host}`}
          action={<button type="button" className="btn sm" disabled={loadingByHost[fh.host] || removing} onClick={() => scanHost(fh.host)}>Retry</button>}
        >
          {fh.reason}
        </Banner>
      ))}

      {resultBanner && (
        <Banner
          tone={resultBanner.tone}
          title={resultBanner.tone === 'good' ? 'Done' : resultBanner.tone === 'bad' ? 'Could not remove' : 'Outcome'}
          action={<button type="button" className="btn sm ghost" onClick={() => setResultBanner(null)}>Dismiss</button>}
        >
          {resultBanner.lines.map((l) => (
            <div key={l.host} className="small"><strong>{l.host}:</strong> {l.text}</div>
          ))}
        </Banner>
      )}

      {isAdmin && (
        <div className="p3-stack">
          {overview && dockerEntries.length === 0 && (
            <EmptyState icon={<Icon.Check />} title="Nothing unused" message="" />
          )}

          {allChecked && nothingFound && failedHosts.length === 0 && (
            <EmptyState icon={<Icon.Check />} title="Nothing unused" message="" />
          )}

          {allChecked && nothingFound && failedHosts.length > 0 && (
            <EmptyState
              icon={<Icon.Warn />}
              title="Could not check all servers"
              message="Retry once they are back online."
              action={<button type="button" className="btn primary" onClick={scanAll}>Retry</button>}
            />
          )}

          {images.length > 0 && (
            <section className="surface panel p3-table-panel">
              <div className="panel-head" style={{ padding: '10px 0 2px' }}>
                <h2>Images</h2>
                <span className="pill">{images.length}</span>
              </div>
              <div className="p3-table-scroll">
                <table className="data">
                  <thead>
                    <tr>
                      <th className="chk" aria-label="Select" />
                      <th>Image</th>
                      <th>Server</th>
                      <th className="r">Size</th>
                      <th className="r">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {images.map((img) => {
                      const entry = entryByHost.get(img.host);
                      const serverPath = entry?.path || `/servers/docker/${encodeURIComponent(img.host)}`;
                      const busy = isHostBusy(img.host);
                      const checked = selectedKeys.includes(img.rowKey);
                      const atLimit = !checked && countSelectedForHost(img.host) >= MAX_IMAGES_PER_REMOVE;
                      const hasTags = Array.isArray(img.tags) && img.tags.length > 0;
                      const shortId = shortImageId(img.id);
                      return (
                        <tr key={img.rowKey} data-slot={entry?.slot}>
                          <td className="chk">
                            <input
                              type="checkbox"
                              aria-label={`Select ${hasTags ? imageDisplayName(img) : `No name (${shortId})`}`}
                              checked={checked}
                              disabled={removing || busy || atLimit}
                              onChange={() => togglePick(img)}
                            />
                          </td>
                          <td>
                            {hasTags ? (
                              <span className="mono small" style={{ fontWeight: 700 }}>{img.tags.join(', ')}</span>
                            ) : (
                              <>
                                <span style={{ fontWeight: 700 }}>No name</span>{' '}
                                <span className="mono small muted">{shortId}</span>
                                {img.names?.length > 0 && <span className="mono small muted"> {img.names.join(', ')}</span>}
                              </>
                            )}
                          </td>
                          <td>
                            <a
                              href={serverPath}
                              onClick={go(serverPath)}
                              style={{ color: 'var(--srv)', fontWeight: 600, textDecoration: 'none' }}
                            >
                              {img.host}
                            </a>
                          </td>
                          <td className="r mono small">{isNum(img.own) ? fmtBytes(img.own) : DASH}</td>
                          <td className="r">
                            <button
                              type="button"
                              className="btn sm"
                              disabled={removing || busy}
                              onClick={() => openImagesConfirm([img])}
                            >
                              Remove
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {volumes.length > 0 && (
            <section className="surface panel p3-table-panel">
              <div className="panel-head" style={{ padding: '10px 0 2px' }}>
                <h2>Volumes</h2>
                <span className="pill">{volumes.length}</span>
              </div>
              <div className="p3-table-scroll">
                <table className="data">
                  <thead>
                    <tr>
                      <th>Volume</th>
                      <th>Server</th>
                      <th className="r">Size</th>
                      <th className="r">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {volumes.map((vol) => {
                      const entry = entryByHost.get(vol.host);
                      const serverPath = entry?.path || `/servers/docker/${encodeURIComponent(vol.host)}`;
                      const busy = isHostBusy(vol.host);
                      return (
                        <tr key={vol.rowKey} data-slot={entry?.slot}>
                          <td className="mono small" style={{ fontWeight: 700 }}>{vol.name}</td>
                          <td>
                            <a
                              href={serverPath}
                              onClick={go(serverPath)}
                              style={{ color: 'var(--srv)', fontWeight: 600, textDecoration: 'none' }}
                            >
                              {vol.host}
                            </a>
                          </td>
                          <td className="r mono small">{isNum(vol.bytes) ? fmtBytes(vol.bytes) : DASH}</td>
                          <td className="r">
                            <button
                              type="button"
                              className="btn sm"
                              disabled={removing || busy}
                              onClick={() => openVolumeConfirm(vol)}
                            >
                              Remove
                            </button>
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
      )}

      {isAdmin && selectedImages.length > 0 && (
        <div className="queue-bar" role="region" aria-label="Selected unused images">
          <div className="queue-bar-left">
            <strong>{selectedImages.length} selected</strong>
          </div>
          <div className="row">
            <button type="button" className="btn sm ghost" disabled={removing} onClick={() => setSelectedKeys([])}>Clear</button>
            <button type="button" className="btn sm primary" disabled={removing} onClick={() => openImagesConfirm(selectedImages)}>
              Remove
            </button>
          </div>
        </div>
      )}

      <Modal
        open={Boolean(confirmState)}
        onClose={closeConfirm}
        closeDisabled={removing}
        title={
          confirmState?.kind === 'images'
            ? `Remove ${confirmState.items.length} image${confirmState.items.length === 1 ? '' : 's'}?`
            : 'Remove volume?'
        }
        footer={(
          <>
            <button type="button" className="btn" disabled={removing} onClick={closeConfirm}>Cancel</button>
            <button
              type="submit"
              form="unused-remove-form"
              className="btn danger primary"
              disabled={!confirmReady || removing}
            >
              {removing ? <><Spinner size={14} /> Removing…</> : 'Remove'}
            </button>
          </>
        )}
      >
        {confirmState && (
          <form id="unused-remove-form" className="field-stack" onSubmit={submitRemove}>
            {confirmBusyHost && (
              <Banner tone="warn" title={`Operation in progress on ${confirmBusyHost}`} />
            )}

            {confirmState.kind === 'images' && (
              <>
                <Banner tone="bad" title="This cannot be undone">
                  Frees {fmtBytes(confirmOwnTotal)}.
                </Banner>
                <ul className="unused-confirm-list">
                  {confirmState.items.map((img) => {
                    const hasTags = Array.isArray(img.tags) && img.tags.length > 0;
                    const shortId = shortImageId(img.id);
                    return (
                      <li key={img.rowKey}>
                        <div className="mono small break-all">
                          <strong>{hasTags ? imageDisplayName(img) : `No name (${shortId})`}</strong>
                        </div>
                        <div className="xs muted">
                          {img.host} · {isNum(img.own) ? fmtBytes(img.own) : DASH}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}

            {confirmState.kind === 'volumes' && (() => {
              const vol = confirmState.items[0];
              return (
                <>
                  <Banner tone="bad" title="This cannot be undone">
                    {vol.host} · {isNum(vol.bytes) ? fmtBytes(vol.bytes) : DASH}
                  </Banner>
                  <div className="mono small break-all"><strong>{vol.name}</strong></div>
                  {vol.watchers?.length > 0 && (
                    <div className="small muted">Also visible to: <span className="mono">{vol.watchers.join(', ')}</span></div>
                  )}
                  <div className="field">
                    <label htmlFor="unused-confirm-input">
                      Type <span className="mono">{requiredConfirmText}</span> to confirm
                    </label>
                    <input
                      id="unused-confirm-input"
                      data-autofocus
                      type="text"
                      className="mono"
                      autoComplete="off"
                      spellCheck={false}
                      disabled={removing || Boolean(confirmBusyHost)}
                      value={confirmText}
                      onChange={(e) => setConfirmText(e.target.value)}
                      placeholder={requiredConfirmText}
                    />
                  </div>
                </>
              );
            })()}
          </form>
        )}
      </Modal>
    </div>
  );
}
