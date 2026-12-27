import React, { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import { orDash } from '../lib/format.js';
import { serverIssueCount } from '../lib/servers.js';
import { Banner, CopyButton, Modal } from './Ui.jsx';

export function DockerHosts({ overview, onNotify, onChanged }) {
  const [hosts, setHosts] = useState(null);
  const [address, setAddress] = useState('');
  const [port, setPort] = useState(22);
  const [offer, setOffer] = useState(null); // what the host showed, and the key made for it
  const [name, setName] = useState('');
  const [trust, setTrust] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [leaving, setLeaving] = useState(null);
  const [byHand, setByHand] = useState(null); // {name, command}: the key stayed on that host

  const load = useCallback(async () => {
    try {
      setHosts(await api.get('/api/docker/hosts'));
    } catch (err) {
      setError(err.message);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const probe = async (e) => {
    e.preventDefault();
    setError('');
    setOffer(null);
    setTrust(false);
    setBusy('probe');
    try {
      const where = { address: address.trim(), port: Number(port) };
      const found = await api.post('/api/docker/hosts/probe', where);
      setOffer({ ...found, ...where });
      setName(found.name || '');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  };

  const connect = async (e) => {
    e.preventDefault();
    setError('');
    setBusy('connect');
    try {
      const made = await api.post('/api/docker/hosts', { name: name.trim(), address: offer.address, port: offer.port, hostKey: offer.hostKey, publicKey: offer.publicKey });
      setOffer(null);
      setAddress('');
      setPort(22);
      onNotify?.(`${made.name} connected.`, 'good');
      await load();
      await onChanged?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  };

  const remove = async () => {
    const host = leaving;
    setBusy('remove');
    setError('');
    try {
      const { command } = await api.del(`/api/docker/hosts/${host}`);
      setByHand(command ? { name: host, command } : null);
      onNotify?.(`${host} removed.`, 'good');
      await load();
      await onChanged?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setLeaving(null);
      setBusy('');
    }
  };

  return (
    <div className="field-stack">
      {error && <Banner tone="bad">{error}</Banner>}
      {byHand && (
        <Banner tone="warn" title={`The console's key is still on ${byHand.name}`} action={<CopyButton value={byHand.command} onNotify={onNotify} />}>
          The host did not answer. Run this there to take the key out: <span className="mono break-all">{byHand.command}</span>
        </Banner>
      )}

      {hosts?.length > 0 && (
        <div className="card-grid">
          {hosts.map((h) => {
            const issues = serverIssueCount(overview, h.name, 'docker');
            return (
              <div key={h.name} className="panel">
                <div className="panel-title">
                  <span className="row" style={{ gap: 8 }}>
                    <span className="kind-badge">Docker</span>
                    <strong style={{ color: 'var(--ink)', fontSize: 15, textTransform: 'none', letterSpacing: 0 }}>{h.name}</strong>
                  </span>
                  <span className="row" style={{ gap: 8 }}>
                    <span className={`status ${h.connected ? 'good' : 'bad'}`}>
                      {h.connected ? 'connected' : 'not answering'}
                    </span>
                    {h.connected && issues > 0 && (
                      <span className="pill bad">{issues} issue{issues === 1 ? '' : 's'}</span>
                    )}
                  </span>
                </div>
                <dl className="kv-list">
                  <div><dt>Address</dt><dd className="mono small">{h.address}{h.port !== 22 ? `:${h.port}` : ''}</dd></div>
                  <div><dt>Key works from</dt><dd className="mono small">{orDash(h.from)}</dd></div>
                  <div><dt>SSH identity</dt><dd className="mono xs break-all">{h.hostKey}</dd></div>
                </dl>
                {h.error && <p className="small muted mt-8">{h.error}</p>}
                <div className="card-foot">
                  <span className="xs muted">SSH over existing Docker</span>
                  <button type="button" className="btn sm danger" onClick={() => setLeaving(h.name)}>Remove</button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="panel review-narrow">
        <div className="panel-title">Add a Docker host</div>
        <p className="small muted" style={{ marginBottom: 14 }}>
          Nothing is installed on it. The console signs in over SSH and uses the Docker that is already there.
        </p>
        <form className="docker-where" onSubmit={probe}>
          <div className="field">
            <label htmlFor="dh-address">Address</label>
            <input id="dh-address" type="text" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="192.0.2.20" autoComplete="off" spellCheck={false} required />
          </div>
          <div className="field port">
            <label htmlFor="dh-port">SSH port</label>
            <input id="dh-port" type="number" min="1" max="65535" value={port} onChange={(e) => setPort(e.target.value)} required />
          </div>
          <button type="submit" className="btn" disabled={Boolean(busy)}>{busy === 'probe' ? 'Looking…' : 'Next'}</button>
        </form>

        {offer && (
          <form className="field-stack mt-16" onSubmit={connect}>
            <div className="field"><label>SSH identity of {offer.address}</label><div className="fingerprint-box">{offer.hostKey}</div></div>
            <label className="ack-check">
              <input type="checkbox" checked={trust} onChange={(e) => setTrust(e.target.checked)} />
              <span>This is the identity of my host.</span>
            </label>
            <div className="field">
              <label>Run this once on the host</label>
              <div className="fingerprint-box">{offer.command}</div>
              <div className="row"><CopyButton value={offer.command} label="Copy command" onNotify={onNotify} /></div>
              <span className="small muted">This key can do anything on that machine, like root. It only works from this console.</span>
            </div>
            <div className="field" style={{ maxWidth: 320 }}>
              <label htmlFor="dh-name">Name</label>
              <input id="dh-name" type="text" value={name} onChange={(e) => setName(e.target.value)} pattern="[a-z][a-z0-9\-]{0,30}" title="Small letters, numbers and hyphens, starting with a letter" autoComplete="off" spellCheck={false} required />
            </div>
            <div><button type="submit" className="btn primary" disabled={!trust || Boolean(busy)}>{busy === 'connect' ? 'Connecting…' : 'Connect'}</button></div>
          </form>
        )}
      </div>

      <Modal
        open={Boolean(leaving)}
        onClose={() => setLeaving(null)}
        closeDisabled={busy === 'remove'}
        title={`Remove ${leaving}?`}
        subtitle="Its containers keep running. The console takes its key off the host and stops showing it."
        footer={(
          <>
            <button type="button" className="btn" disabled={busy === 'remove'} onClick={() => setLeaving(null)}>Cancel</button>
            <button type="button" className="btn danger primary" disabled={busy === 'remove'} onClick={remove}>{busy === 'remove' ? 'Removing…' : 'Remove host'}</button>
          </>
        )}
      />
    </div>
  );
}
