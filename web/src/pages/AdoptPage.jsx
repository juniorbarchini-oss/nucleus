import React, { useEffect, useRef, useState } from 'react';
import { APP_NAME } from '../lib/brand.js';
import { api } from '../lib/api.js';
import { orDash } from '../lib/format.js';
import { Icon } from '../components/Icons.jsx';
import { ImportForm } from '../components/ImportForm.jsx';
import { Banner, EmptyState } from '../components/Ui.jsx';

export function AdoptPage({ user, navigate, onNotify, onRefreshOverview }) {
  const isAdmin = user?.role === 'admin';
  const [candidates, setCandidates] = useState(null);
  const [options, setOptions] = useState(null);
  const [error, setError] = useState('');
  const [activeVmid, setActiveVmid] = useState(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const buttonsRef = useRef({});
  const returnToRef = useRef(null);

  const load = async () => {
    setError('');
    try {
      const [c, o] = await Promise.all([api.get('/api/candidates'), api.get('/api/options')]);
      setCandidates(c.candidates || []);
      setOptions(o);
    } catch (err) {
      setError(err.message);
    }
  };

  useEffect(() => { if (isAdmin) load(); }, [isAdmin]);
  useEffect(() => {
    if (activeVmid === null) buttonsRef.current[returnToRef.current]?.focus();
  }, [activeVmid]);

  if (!isAdmin) {
    return <Banner tone="info" title="Admin required">Only administrators can import existing containers.</Banner>;
  }

  const open = (vmid) => {
    setSaveError('');
    setActiveVmid(vmid);
  };

  const cancel = () => {
    returnToRef.current = activeVmid;
    setActiveVmid(null);
  };

  const importContainer = async (c, payload) => {
    setSaving(true);
    setSaveError('');
    try {
      await api.post(`/api/apps/${c.vmid}/enroll`, payload);
      onNotify?.(payload.image ? `Imported ${c.name}.` : `Imported ${c.name} as manage only.`, 'good');
      setActiveVmid(null);
      await onRefreshOverview?.();
      navigate(`/apps/${c.vmid}`);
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
          <button type="button" className="btn" onClick={load}><Icon.Refresh /> Refresh</button>
        </div>
      </div>

      {error && <Banner tone="bad">{error}</Banner>}
      {!candidates && !error && <div className="skeleton-card"><div className="skel h24" /><div className="skel h44" /></div>}

      {candidates && candidates.length === 0 && (
        <EmptyState icon={<Icon.Adopt />} title="Nothing to import" message="Tag an existing OCI LXC with 'oci' in Proxmox to see it here." />
      )}

      {candidates && candidates.length > 0 && (
        <div className="card-grid">
          {candidates.map((c) => {
            const isOpen = activeVmid === c.vmid;
            return (
              <div key={c.vmid} className={`panel ${isOpen ? 'import-open span-full' : ''}`}>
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
                      ref={(el) => { buttonsRef.current[c.vmid] = el; }}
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
