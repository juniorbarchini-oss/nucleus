import React, { useEffect, useRef, useState } from 'react';
import { APP_NAME } from '../lib/brand.js';
import { api } from '../lib/api.js';
import { orDash } from '../lib/format.js';
import { ociAppPath } from '../lib/servers.js';
import { Icon } from '../components/Icons.jsx';
import { ImportForm } from '../components/ImportForm.jsx';
import { Banner, EmptyState } from '../components/Ui.jsx';

export function AdoptPage({ servers = [], search = '', user, navigate, onNotify, onRefreshOverview }) {
  const isAdmin = user?.role === 'admin';
  const initialServer = (() => {
    const q = new URLSearchParams(search || '').get('server');
    if (q && servers.some((s) => s.id === q)) return q;
    return servers[0]?.id || '';
  })();
  const [serverId, setServerId] = useState(initialServer);
  const [candidates, setCandidates] = useState(null);
  const [options, setOptions] = useState(null);
  const [error, setError] = useState('');
  const [activeKey, setActiveKey] = useState(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const buttonsRef = useRef({});
  const returnToRef = useRef(null);
  const reqRef = useRef(0);

  useEffect(() => {
    if (!serverId && servers.length > 0) setServerId(servers[0].id);
  }, [serverId, servers]);

  const load = async (target = serverId) => {
    if (!target) return;
    const reqId = ++reqRef.current;
    setError('');
    setCandidates(null);
    setOptions(null);
    setActiveKey(null);
    try {
      const base = `/api/servers/${encodeURIComponent(target)}`;
      const [c, o] = await Promise.all([api.get(`${base}/candidates`), api.get(`${base}/options`)]);
      if (reqId !== reqRef.current) return;
      setCandidates(c.candidates || []);
      setOptions(o);
    } catch (err) {
      if (reqId === reqRef.current) setError(err.message);
    }
  };

  useEffect(() => { if (isAdmin && serverId) load(serverId); }, [isAdmin, serverId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (activeKey === null) buttonsRef.current[returnToRef.current]?.focus();
  }, [activeKey]);

  if (!isAdmin) {
    return <Banner tone="info" title="Admin required">Only administrators can import existing containers.</Banner>;
  }

  const keyOf = (vmid) => `${serverId}/${vmid}`;

  const open = (vmid) => {
    setSaveError('');
    setActiveKey(keyOf(vmid));
  };

  const cancel = () => {
    returnToRef.current = activeKey;
    setActiveKey(null);
  };

  const importContainer = async (c, payload) => {
    setSaving(true);
    setSaveError('');
    try {
      await api.post(`/api/servers/${encodeURIComponent(serverId)}/apps/${c.vmid}/enroll`, payload);
      onNotify?.(payload.image ? `Imported ${c.name}.` : `Imported ${c.name} as manage only.`, 'good');
      setActiveKey(null);
      await onRefreshOverview?.();
      navigate(ociAppPath(serverId, c.vmid));
    } catch (err) {
      setSaveError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div>
      <div className="page-head">
        <div>
          <span className="eyebrow">Discovery</span>
          <h1>Import containers</h1>
          <p className="lede">Existing Proxmox LXCs tagged <span className="mono">oci</span> that are not yet managed by {APP_NAME}.</p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn" onClick={() => load(serverId)}><Icon.Refresh /> Refresh</button>
        </div>
      </div>

      {servers.length > 1 && (
        <div className="panel" style={{ marginBottom: 16 }}>
          <div className="field" style={{ maxWidth: 320 }}>
            <label htmlFor="adopt-server">Proxmox server</label>
            <select id="adopt-server" value={serverId} onChange={(e) => setServerId(e.target.value)}>
              {servers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
        </div>
      )}

      {error && <Banner tone="bad">{error}</Banner>}
      {!candidates && !error && <div className="skeleton-card"><div className="skel h24" /><div className="skel h44" /></div>}

      {candidates && candidates.length === 0 && (
        <EmptyState icon={<Icon.Adopt />} title="Nothing to import" message="Tag an existing OCI LXC with 'oci' in Proxmox to see it here." />
      )}

      {candidates && candidates.length > 0 && (
        <div className="card-grid">
          {candidates.map((c) => {
            const rowKey = keyOf(c.vmid);
            const isOpen = activeKey === rowKey;
            return (
              <div key={rowKey} className={`panel ${isOpen ? 'import-open span-full' : ''}`}>
                <div className="panel-title">
                  <span className="row" style={{ gap: 8 }}>
                    <span className="kind-badge oci">OCI</span>
                    <span className="mono xs muted">CT {c.vmid}</span>
                  </span>
                  {c.allowed ? <span className="tag good">allowed</span> : <span className="tag warn">blocked</span>}
                </div>
                <h2 style={{ marginBottom: 6 }}>{c.name}</h2>
                <dl className="kv-list">
                  <div><dt>IP address</dt><dd className="mono small">{orDash(c.ip)}</dd></div>
                  <div><dt>Data paths</dt><dd className="mono small">{c.data_paths?.length ? c.data_paths.join(', ') : 'none'}</dd></div>
                </dl>

                {!c.allowed && (
                  <p className="xs muted mt-8">Blocked by <span className="mono">/etc/oci-console/only</span>.</p>
                )}

                {c.allowed && !isOpen && (
                  <div className="card-foot">
                    <span className="xs muted">Ready to inspect</span>
                    <button
                      type="button"
                      ref={(el) => { buttonsRef.current[rowKey] = el; }}
                      className="btn primary sm"
                      aria-label={`Import ${c.name}`}
                      disabled={saving}
                      onClick={() => open(c.vmid)}
                    >
                      Import
                    </button>
                  </div>
                )}

                {isOpen && (
                  <ImportForm
                    server={serverId}
                    candidate={c}
                    storages={options?.storages || []}
                    saving={saving}
                    error={saveError}
                    onCancel={cancel}
                    onImport={(payload) => importContainer(c, payload)}
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
