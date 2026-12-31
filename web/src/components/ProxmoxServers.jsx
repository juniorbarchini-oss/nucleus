import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import { fmtTime, orDash } from '../lib/format.js';
import {
  PROXMOX_CMD_NOTE,
  PROXMOX_REMOVE_NOTE,
  buildConnectPayload,
  classifyConnectError,
  proxmoxFormMeta,
} from '../lib/proxmox-servers.js';
import { serverIssueCount } from '../lib/servers.js';
import { Banner, CopyButton, Modal } from './Ui.jsx';

export function ProxmoxIdentityFields({
  probe,
  trusted,
  onTrustChange,
  onNotify,
  confirmLabel = 'I confirm both fingerprints belong to this Proxmox server.',
}) {
  return (
    <>
      <div className="field">
        <label>TLS certificate fingerprint</label>
        <div className="fingerprint-box">{probe.certificate.fingerprint}</div>
        {(probe.certificate.name || probe.certificate.until) && (
          <span className="help">
            Subject: {orDash(probe.certificate.name)} · Valid until: {probe.certificate.until ? fmtTime(probe.certificate.until) : orDash(null)}
          </span>
        )}
      </div>
      <div className="field">
        <label>SSH host key fingerprint</label>
        <div className="fingerprint-box">{probe.hostKey}</div>
      </div>
      <label className="ack-check">
        <input type="checkbox" checked={trusted} onChange={(e) => onTrustChange(e.target.checked)} />
        <span>{confirmLabel}</span>
      </label>
      <div className="field">
        <label>Run this once on the server as root</label>
        <div className="fingerprint-box">{probe.command}</div>
        <div className="row">
          <CopyButton value={probe.command} label="Copy command" onNotify={onNotify} />
        </div>
        <span className="small muted">{PROXMOX_CMD_NOTE}</span>
      </div>
    </>
  );
}

export function ProxmoxServers({ overview, onNotify, onChanged }) {
  const [servers, setServers] = useState(null);
  const [mode, setMode] = useState('add'); // 'add' | 'reconnect'
  const [editServerId, setEditServerId] = useState(null);
  const [url, setUrl] = useState('');
  const [port, setPort] = useState(22);
  const [probe, setProbe] = useState(null);
  const [trusted, setTrusted] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [formError, setFormError] = useState('');
  const [notice, setNotice] = useState('');
  const [leaving, setLeaving] = useState(null); // server object
  const [byHand, setByHand] = useState(null); // { name, command }
  const flowTurn = useRef(0);
  const formRef = useRef(null);

  const load = useCallback(async () => {
    try {
      const list = (await api.get('/api/servers')) || [];
      setServers(list);
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const editingServer = mode === 'reconnect'
    ? (servers || []).find((s) => s.id === editServerId) || null
    : null;
  const meta = proxmoxFormMeta(editingServer);

  const resetForm = (nextMode = 'add', target = null) => {
    flowTurn.current += 1;
    setMode(nextMode);
    setEditServerId(target?.id ?? null);
    setUrl(target?.url || '');
    setPort(target?.port || 22);
    setProbe(null);
    setTrusted(false);
    setBusy('');
    setFormError('');
    setNotice('');
  };

  const openReconnect = (srv) => {
    resetForm('reconnect', srv);
    setTimeout(() => formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 0);
  };

  const openAdd = () => {
    resetForm('add', null);
    setTimeout(() => formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 0);
  };

  const runProbe = async (e) => {
    e.preventDefault();
    setFormError('');
    setNotice('');
    setProbe(null);
    setTrusted(false);
    setBusy('probe');
    const mine = ++flowTurn.current;
    try {
      const res = await api.post('/api/servers/probe', { url: url.trim(), port: Number(port) });
      if (mine !== flowTurn.current) return;
      setProbe(res);
      setPort(res.port || 22);
    } catch (err) {
      if (mine === flowTurn.current) setFormError(err.message);
    } finally {
      if (mine === flowTurn.current) setBusy('');
    }
  };

  const connect = async (e) => {
    e.preventDefault();
    if (!probe || !trusted) return;
    setFormError('');
    setNotice('');
    setBusy('connect');
    const mine = ++flowTurn.current;
    const targetId = editingServer?.id ?? null;
    try {
      const payload = buildConnectPayload({ probe, port, targetId });
      const res = await api.post('/api/servers', payload);
      setByHand(null); // that command would now take out the new key
      if (mine !== flowTurn.current) {
        await load();
        return;
      }
      if (res.warnings?.length) {
        onNotify?.(`Connected to ${res.name} with warnings.`, 'warn');
        setNotice(res.warnings.join(' · '));
      } else {
        onNotify?.(`Connected to ${res.name}.`, 'good');
      }
      resetForm('add', null);
      if (res.warnings?.length) setNotice(res.warnings.join(' · '));
      await load();
      await onChanged?.();
    } catch (err) {
      if (mine !== flowTurn.current) return;
      const decision = classifyConnectError(err);
      if (decision.action === 'restart') {
        setProbe(null);
        setTrusted(false);
      }
      setFormError(decision.message);
    } finally {
      if (mine === flowTurn.current) setBusy('');
    }
  };

  const remove = async () => {
    const srv = leaving;
    if (!srv) return;
    flowTurn.current += 1;
    setBusy('remove');
    setError('');
    try {
      const { command } = await api.del(`/api/servers/${encodeURIComponent(srv.id)}`);
      setByHand(command ? { name: srv.name, command } : null);
      onNotify?.(`${srv.name} removed.`, 'good');
      if (editServerId === srv.id) resetForm('add', null);
      await load();
      await onChanged?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setLeaving(null);
      setBusy('');
    }
  };

  // What was seen, or is still being asked, was about another address.
  const dropProbe = () => {
    flowTurn.current += 1;
    setProbe(null);
    setTrusted(false);
    setBusy('');
  };

  const handleUrlChange = (val) => {
    setUrl(val);
    dropProbe();
  };

  const handlePortChange = (val) => {
    setPort(val);
    dropProbe();
  };

  return (
    <div className="field-stack">
      {error && <Banner tone="bad">{error}</Banner>}
      {notice && <Banner tone="warn" title="Connected with warnings">{notice}</Banner>}
      {byHand && (
        <Banner
          tone="warn"
          title={`The console's key and token are still on ${byHand.name}`}
          action={<CopyButton value={byHand.command} label="Copy command" onNotify={onNotify} />}
        >
          The server did not answer. Run this there as root to remove them:{' '}
          <span className="mono break-all">{byHand.command}</span>
        </Banner>
      )}

      {servers?.length > 0 && (
        <div className="card-grid">
          {servers.map((server) => {
            const issues = serverIssueCount(overview, server.id, 'oci');
            const isEditing = editingServer?.id === server.id;
            return (
              <div key={server.id} className="panel">
                <div className="panel-title">
                  <span className="row" style={{ gap: 8 }}>
                    <span className="kind-badge">Proxmox</span>
                    <strong style={{ color: 'var(--ink)', fontSize: 15, textTransform: 'none', letterSpacing: 0 }}>
                      {server.name}
                    </strong>
                  </span>
                  <span className="row" style={{ gap: 8 }}>
                    <span className={`status ${server.connected ? 'good' : 'bad'}`}>
                      {server.connected ? 'connected' : 'disconnected'}
                    </span>
                    {server.connected && issues > 0 && (
                      <span className="pill bad">{issues} issue{issues === 1 ? '' : 's'}</span>
                    )}
                  </span>
                </div>
                <dl className="kv-list">
                  <div><dt>Address</dt><dd className="mono small">{orDash(server.url)}</dd></div>
                  <div><dt>SSH port</dt><dd className="mono small">{orDash(server.port)}</dd></div>
                  <div><dt>Allowed VMIDs</dt><dd className="mono small">{orDash(server.only)}</dd></div>
                  <div><dt>TLS fingerprint</dt><dd className="mono xs break-all">{orDash(server.certificate)}</dd></div>
                  <div><dt>SSH host key</dt><dd className="mono xs break-all">{orDash(server.hostKey)}</dd></div>
                </dl>
                <div className="card-foot">
                  <span className="xs muted mono">{server.id}</span>
                  <div className="row" style={{ gap: 8 }}>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={Boolean(busy)}
                      onClick={() => openReconnect(server)}
                    >
                      {isEditing ? 'Reconnecting…' : 'Reconnect'}
                    </button>
                    <button
                      type="button"
                      className="btn sm danger"
                      disabled={Boolean(busy)}
                      onClick={() => setLeaving(server)}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div ref={formRef} className="panel review-narrow">
        <div className="panel-title">
          <span className="row" style={{ gap: 8 }}>
            <span className={`tag ${meta.mode === 'reconnect' ? 'warn' : 'accent'}`}>{meta.badge}</span>
            <span>{meta.title}</span>
          </span>
          {(meta.mode === 'reconnect' || probe) && (
            <button type="button" className="btn sm ghost" disabled={busy === 'connect'} onClick={openAdd}>
              {meta.mode === 'reconnect' ? 'Cancel reconnect' : 'Start over'}
            </button>
          )}
        </div>
        <p className="small muted" style={{ marginBottom: 14 }}>{meta.subtitle}</p>
        {formError && <Banner tone="bad">{formError}</Banner>}

        <form className="docker-where" onSubmit={runProbe}>
          <div className="field">
            <label htmlFor="pve-address">Proxmox API URL</label>
            <input
              id="pve-address"
              type="url"
              value={url}
              onChange={(e) => handleUrlChange(e.target.value)}
              disabled={busy === 'connect'}
              placeholder="https://192.0.2.5:8006"
              autoComplete="off"
              spellCheck={false}
              required
            />
          </div>
          <div className="field port">
            <label htmlFor="pve-port">SSH port</label>
            <input
              id="pve-port"
              type="number"
              min="1"
              max="65535"
              value={port}
              onChange={(e) => handlePortChange(e.target.value)}
              disabled={busy === 'connect'}
              required
            />
          </div>
          <button type="submit" className="btn" disabled={busy === 'probe' || busy === 'connect'}>
            {busy === 'probe' ? 'Probing…' : 'Probe fingerprints'}
          </button>
        </form>

        {probe && (
          <form className="field-stack mt-16" onSubmit={connect}>
            <ProxmoxIdentityFields
              probe={probe}
              trusted={trusted}
              onTrustChange={setTrusted}
              onNotify={onNotify}
            />
            <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
              <span className="xs muted">
                Installs the restricted host helper and dedicated API token. May take up to a minute.
              </span>
              <button type="submit" className="btn primary" disabled={!trusted || Boolean(busy)}>
                {busy === 'connect' ? 'Connecting…' : meta.submitLabel}
              </button>
            </div>
          </form>
        )}
      </div>

      <Modal
        open={Boolean(leaving)}
        onClose={() => setLeaving(null)}
        closeDisabled={busy === 'remove'}
        title={`Remove ${leaving?.name || 'server'}?`}
        subtitle={PROXMOX_REMOVE_NOTE}
        footer={(
          <>
            <button type="button" className="btn" disabled={busy === 'remove'} onClick={() => setLeaving(null)}>Cancel</button>
            <button type="button" className="btn danger primary" disabled={busy === 'remove'} onClick={remove}>
              {busy === 'remove' ? 'Removing…' : 'Remove server'}
            </button>
          </>
        )}
      />
    </div>
  );
}
