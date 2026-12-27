import React, { useState } from 'react';
import { api } from '../lib/api.js';
import { APP_NAME } from '../lib/brand.js';
import { BrandLogo, BrandWatermark } from '../components/Icons.jsx';
import { ThemeToggle } from '../components/Shell.jsx';
import { Banner, SecretInput } from '../components/Ui.jsx';

export function LoginPage({ theme, onToggleTheme, onSignedIn }) {
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [totpToken, setTotpToken] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submitCredentials = async (e) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const res = await api.post('/api/login', { name: name.trim(), password });
      if (res.needCode && res.token) {
        setTotpToken(res.token);
        setPassword('');
      } else if (res.user) {
        await onSignedIn(res.user);
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const submitCode = async (e) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const res = await api.post('/api/login', { token: totpToken, code: code.trim() });
      if (res.user) await onSignedIn(res.user);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-screen" style={{ position: 'relative' }}>
      <BrandWatermark variant="login" />
      <div className="login-topbar" style={{ zIndex: 2 }}>
        <ThemeToggle theme={theme} onToggleTheme={onToggleTheme} />
      </div>

      <div className="signin-card" style={{ position: 'relative', zIndex: 1 }}>
        <div className="signin-head">
          <BrandLogo large />
          <div>
            <h1>{APP_NAME}</h1>
            <p className="signin-sub">{totpToken ? 'Two-factor verification' : 'Sign in to manage your servers'}</p>
          </div>
        </div>

        {error && <Banner tone="bad">{error}</Banner>}

        {!totpToken ? (
          <form className="field-stack" onSubmit={submitCredentials}>
            <div className="field">
              <label htmlFor="login-name">Username</label>
              <input id="login-name" type="text" value={name} onChange={(e) => setName(e.target.value)} autoComplete="username" required autoFocus />
            </div>
            <div className="field">
              <label htmlFor="login-pass">Password</label>
              <SecretInput id="login-pass" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
            </div>
            <button type="submit" className="btn primary" disabled={busy}>
              {busy ? 'Signing in…' : 'Sign in'}
            </button>
          </form>
        ) : (
          <form className="field-stack" onSubmit={submitCode}>
            <div className="field">
              <label htmlFor="login-code">6-digit authenticator code</label>
              <input
                id="login-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="123456"
                required
                autoFocus
              />
              <span className="help">Enter the current code from your authenticator app.</span>
            </div>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <button type="button" className="btn ghost" onClick={() => { setTotpToken(''); setCode(''); setError(''); }}>
                Back
              </button>
              <button type="submit" className="btn primary" disabled={busy}>
                {busy ? 'Verifying…' : 'Verify code'}
              </button>
            </div>
          </form>
        )}

        <div className="signin-foot">
          <span>Authentication required</span>
          <span className="mono">Session cookie</span>
        </div>
      </div>
    </div>
  );
}
