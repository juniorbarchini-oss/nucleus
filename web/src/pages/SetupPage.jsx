import React, { useState } from 'react';
import { api } from '../lib/api.js';
import { APP_NAME } from '../lib/brand.js';
import { BrandLogo } from '../components/Icons.jsx';
import { ThemeToggle } from '../components/Shell.jsx';
import { Banner, SecretInput } from '../components/Ui.jsx';
import { fmtTime } from '../lib/format.js';

export function SetupPage({ appState, theme, onToggleTheme, onComplete, onNotify }) {
  const initialStep = appState.setup ? 1 : 2;
  const [step, setStep] = useState(initialStep);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // Step 1: Account
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPw, setConfirmPw] = useState('');

  // Step 2: Server
  const [url, setUrl] = useState('');
  const [probe, setProbe] = useState(null);
  const [port, setPort] = useState(22);
  const [trusted, setTrusted] = useState(false);
  const [rootPassword, setRootPassword] = useState('');
  const [warnings, setWarnings] = useState([]);

  const submitAccount = async (e) => {
    e.preventDefault();
    setError('');
    if (password.length < 10 || password.length > 200) {
      setError('Password must be between 10 and 200 characters.');
      return;
    }
    if (password !== confirmPw) {
      setError('Passwords do not match.');
      return;
    }
    setBusy(true);
    try {
      await api.post('/api/setup', { name: name.trim(), password });
      onNotify?.('Administrator account created.', 'good');
      setPassword('');
      setConfirmPw('');
      setStep(2);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const runProbe = async (e) => {
    e.preventDefault();
    setError('');
    setTrusted(false);
    setProbe(null);
    setBusy(true);
    try {
      const res = await api.post('/api/servers/probe', { url: url.trim(), port: Number(port) });
      setProbe(res);
      setPort(res.port || 22);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const connectServer = async (e) => {
    e.preventDefault();
    setError('');
    if (!probe || !trusted) {
      setError('Confirm both fingerprints before connecting.');
      return;
    }
    if (!rootPassword) {
      setError('Enter the Proxmox root password to install the host helper once.');
      return;
    }
    setBusy(true);
    try {
      const res = await api.post('/api/servers', {
        url: probe.url,
        port: Number(port),
        certificate: probe.certificate.fingerprint,
        hostKey: probe.hostKey,
        password: rootPassword,
      });
      setRootPassword('');
      if (res.warnings?.length) {
        setWarnings(res.warnings);
        onNotify?.('Server connected with warnings.', 'warn');
      } else {
        onNotify?.(`Connected to ${res.name}.`, 'good');
        await onComplete();
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="setup-shell">
      <div className="login-topbar">
        <ThemeToggle theme={theme} onToggleTheme={onToggleTheme} />
      </div>

      <div className="setup-card">
        <div className="signin-head">
          <BrandLogo large />
          <div>
            <h1>Set up {APP_NAME}</h1>
            <p className="signin-sub">First-time setup for your Proxmox VE host.</p>
          </div>
        </div>

        <div className="wizard-steps two">
          <div className={`wizard-step ${step === 1 ? 'active' : 'done'}`}>
            <span className="ws-num">{step > 1 ? '✓' : '1'}</span>
            <span className="ws-lbl">Account</span>
          </div>
          <div className={`wizard-step ${step === 2 ? 'active' : ''}`}>
            <span className="ws-num">2</span>
            <span className="ws-lbl">Proxmox host</span>
          </div>
        </div>

        {error && <Banner tone="bad" title="Could not continue">{error}</Banner>}

        {warnings.length > 0 && (
          <Banner
            tone="warn"
            title="Server connected with warnings"
            action={<button type="button" className="btn sm primary" onClick={onComplete}>Open console</button>}
          >
            {warnings.join(' · ')}
          </Banner>
        )}

        {step === 1 && (
          <form className="field-stack" onSubmit={submitAccount}>
            <div className="field">
              <label htmlFor="setup-user">Administrator username</label>
              <input id="setup-user" type="text" value={name} onChange={(e) => setName(e.target.value)} autoComplete="username" required />
            </div>
            <div className="field-grid">
              <div className="field">
                <label htmlFor="setup-pass">Password (10–200 chars)</label>
                <SecretInput id="setup-pass" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" required minLength={10} maxLength={200} />
              </div>
              <div className="field">
                <label htmlFor="setup-pass2">Confirm password</label>
                <SecretInput id="setup-pass2" value={confirmPw} onChange={(e) => setConfirmPw(e.target.value)} autoComplete="new-password" required minLength={10} maxLength={200} />
              </div>
            </div>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="submit" className="btn primary" disabled={busy}>
                {busy ? 'Creating…' : 'Create account & continue'}
              </button>
            </div>
          </form>
        )}

        {step === 2 && warnings.length === 0 && (
          <div className="field-stack">
            {!appState.secure && (
              <Banner tone="warn" title="Unencrypted connection (plain HTTP)">
                This page was opened over HTTP. Your Proxmox root password will travel unencrypted over the local network. Use HTTPS if this network is not fully trusted.
              </Banner>
            )}

            <form className="field-stack" onSubmit={runProbe}>
              <div className="field">
                <label htmlFor="srv-url">Proxmox API address</label>
                <div className="docker-where">
                  <div className="field">
                    <input id="srv-url" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://192.0.2.5:8006" required />
                  </div>
                  <div className="field port">
                    <input type="number" min="1" max="65535" value={port} onChange={(e) => setPort(e.target.value)} aria-label="SSH port" title="SSH port" required />
                  </div>
                  <button type="submit" className="btn" disabled={busy}>
                    {busy ? 'Probing…' : 'Probe fingerprints'}
                  </button>
                </div>
                <span className="help">Reads TLS certificate and SSH host key without sending any credentials.</span>
              </div>
            </form>

            {probe && (
              <form className="field-stack" onSubmit={connectServer}>
                <div className="field">
                  <label>TLS certificate fingerprint</label>
                  <div className="fingerprint-box">{probe.certificate.fingerprint}</div>
                  <span className="help">
                    Subject: {probe.certificate.name || '—'} · Valid until: {fmtTime(probe.certificate.until)}
                  </span>
                </div>
                <div className="field">
                  <label>SSH host key fingerprint</label>
                  <div className="fingerprint-box">{probe.hostKey}</div>
                </div>
                <label className="ack-check">
                  <input type="checkbox" checked={trusted} onChange={(e) => setTrusted(e.target.checked)} />
                  <span>I verified both the TLS certificate and SSH host key belong to this Proxmox host.</span>
                </label>

                <div className="field-grid">
                  <div className="field">
                    <label htmlFor="srv-rootpw">Host root password (used once, never stored)</label>
                    <SecretInput id="srv-rootpw" value={rootPassword} onChange={(e) => setRootPassword(e.target.value)} autoComplete="off" required />
                  </div>
                </div>

                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span className="xs muted">Installs the restricted host helper and dedicated API token. May take up to a minute.</span>
                  <button type="submit" className="btn primary" disabled={busy || !trusted}>
                    {busy ? 'Connecting…' : 'Connect server'}
                  </button>
                </div>
              </form>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
