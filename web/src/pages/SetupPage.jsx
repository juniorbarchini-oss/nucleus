import React, { useRef, useState } from 'react';
import { api } from '../lib/api.js';
import { APP_NAME } from '../lib/brand.js';
import { buildConnectPayload, classifyConnectError } from '../lib/proxmox-servers.js';
import { BrandLogo } from '../components/Icons.jsx';
import { ProxmoxIdentityFields } from '../components/ProxmoxServers.jsx';
import { ThemeToggle } from '../components/Shell.jsx';
import { Banner, SecretInput } from '../components/Ui.jsx';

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
  const [warnings, setWarnings] = useState([]);
  const flowTurn = useRef(0);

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
    const mine = ++flowTurn.current;
    try {
      const res = await api.post('/api/servers/probe', { url: url.trim(), port: Number(port) });
      if (mine !== flowTurn.current) return;
      setProbe(res);
      setPort(res.port || 22);
    } catch (err) {
      if (mine === flowTurn.current) setError(err.message);
    } finally {
      if (mine === flowTurn.current) setBusy(false);
    }
  };

  const connectServer = async (e) => {
    e.preventDefault();
    setError('');
    if (!probe || !trusted) {
      setError('Confirm both fingerprints before connecting.');
      return;
    }
    setBusy(true);
    const mine = ++flowTurn.current;
    try {
      const payload = buildConnectPayload({ probe, port });
      const res = await api.post('/api/servers', payload);
      if (mine !== flowTurn.current) return;
      if (res.warnings?.length) {
        setWarnings(res.warnings);
        onNotify?.('Server connected with warnings.', 'warn');
      } else {
        onNotify?.(`Connected to ${res.name}.`, 'good');
        await onComplete();
      }
    } catch (err) {
      if (mine !== flowTurn.current) return;
      const decision = classifyConnectError(err);
      if (decision.action === 'restart') {
        setProbe(null);
        setTrusted(false);
      }
      setError(decision.message);
    } finally {
      if (mine === flowTurn.current) setBusy(false);
    }
  };

  // What was seen, or is still being asked, was about another address.
  const dropProbe = () => {
    flowTurn.current += 1;
    setProbe(null);
    setTrusted(false);
    setBusy(false);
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
            <form className="field-stack" onSubmit={runProbe}>
              <div className="field">
                <label htmlFor="srv-url">Proxmox API address</label>
                <div className="docker-where">
                  <div className="field">
                    <input id="srv-url" type="url" value={url} onChange={(e) => handleUrlChange(e.target.value)}
                  disabled={busy && Boolean(probe)} placeholder="https://192.0.2.5:8006" required />
                  </div>
                  <div className="field port">
                    <input type="number" min="1" max="65535" value={port} onChange={(e) => handlePortChange(e.target.value)}
                  disabled={busy && Boolean(probe)} aria-label="SSH port" title="SSH port" required />
                  </div>
                  <button type="submit" className="btn" disabled={busy}>
                    {busy ? 'Probing…' : 'Probe fingerprints'}
                  </button>
                </div>
                <span className="help">Reads the TLS certificate and SSH host key without changing anything on the server.</span>
              </div>
            </form>

            {probe && (
              <form className="field-stack" onSubmit={connectServer}>
                <ProxmoxIdentityFields
                  probe={probe}
                  trusted={trusted}
                  onTrustChange={setTrusted}
                  onNotify={onNotify}
                  confirmLabel="I verified both the TLS certificate and SSH host key belong to this Proxmox host."
                />

                <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
                  <span className="xs muted">Installs the restricted host helper and dedicated API token. May take up to a minute.</span>
                  <button type="submit" className="btn primary" disabled={busy || !trusted}>
                    {busy ? 'Connecting…' : 'Connect'}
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
