import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api.js';
import { APP_NAME } from '../lib/brand.js';
import { DASH, fmtTime, orDash } from '../lib/format.js';
import { serverIssueCount } from '../lib/servers.js';
import {
  MANUAL_UPDATE_CMD, NUCLEUS_IMAGE, NUCLEUS_REPO_URL, NUCLEUS_THIRD_PARTY_URL, formatProgramState, parseNotes, safeExternalUrl,
} from '../lib/version.js';
import { DockerHosts } from '../components/DockerHosts.jsx';
import { Icon } from '../components/Icons.jsx';
import { Banner, CopyButton, SecretInput } from '../components/Ui.jsx';

function NotesBlock({ notes }) {
  const blocks = useMemo(() => parseNotes(notes), [notes]);
  if (!blocks.length) return null;
  return (
    <div className="about-notes">
      {blocks.map((block, i) => {
        if (block.kind === 'heading') return <h4 key={i}>{block.text}</h4>;
        if (block.kind === 'list') {
          return (
            <ul key={i}>
              {block.items.map((item, j) => <li key={j}>{item}</li>)}
            </ul>
          );
        }
        return <p key={i}>{block.text}</p>;
      })}
    </div>
  );
}

const ADMIN_TABS = new Set(['users', 'server', 'docker', 'portainer']);
const ALL_TABS = new Set(['account', 'totp', 'users', 'server', 'docker', 'portainer', 'about']);

function tabFromSearch(search, isAdmin) {
  const raw = new URLSearchParams(search || '').get('tab');
  if (raw && ALL_TABS.has(raw) && (isAdmin || !ADMIN_TABS.has(raw))) return raw;
  return 'account';
}

export function SettingsPage({ appState, overview, user, search, navigate, version, onRefreshVersion, onVersionUpdated, onNotify, onRefreshState }) {
  const isAdmin = user?.role === 'admin';
  const [tab, setTab] = useState(() => tabFromSearch(search, isAdmin));
  const [checkingVersion, setCheckingVersion] = useState(false);
  const [checkStatus, setCheckStatus] = useState('');

  useEffect(() => {
    setTab(tabFromSearch(search, isAdmin));
  }, [search, isAdmin]);

  // Account password
  const [curPw, setCurPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [pwBusy, setPwBusy] = useState(false);

  // Two-factor
  const [totpSetup, setTotpSetup] = useState(null);
  const [totpCode, setTotpCode] = useState('');
  const [totpDisablePw, setTotpDisablePw] = useState('');
  const [totpBusy, setTotpBusy] = useState(false);

  // Users (admin)
  const [users, setUsers] = useState([]);
  const [newUserName, setNewUserName] = useState('');
  const [newUserPw, setNewUserPw] = useState('');
  const [newUserRole, setNewUserRole] = useState('viewer');

  // Server (admin)
  const [server, setServer] = useState(null);
  const [srvUrl, setSrvUrl] = useState('');
  const [srvProbe, setSrvProbe] = useState(null);
  const [srvTrust, setSrvTrust] = useState(false);
  const [srvPort, setSrvPort] = useState(22);
  const [srvRootPw, setSrvRootPw] = useState('');

  // Portainer (admin)
  const [portainer, setPortainer] = useState(null);
  const [ptUrl, setPtUrl] = useState('');
  const [ptToken, setPtToken] = useState('');
  const [ptProbe, setPtProbe] = useState(null);
  const [ptTrust, setPtTrust] = useState(false);

  const [error, setError] = useState('');

  const loadAdminTab = useCallback(async (t) => {
    if (!isAdmin) return;
    setError('');
    try {
      if (t === 'users') {
        const list = await api.get('/api/users');
        setUsers(list || []);
      }
      if (t === 'server') {
        const s = await api.get('/api/server');
        setServer(s);
        if (s?.url) setSrvUrl(s.url);
        if (s?.port) setSrvPort(s.port);
      }
      if (t === 'portainer') {
        const pt = await api.get('/api/portainer');
        setPortainer(pt);
        if (pt?.url) setPtUrl(pt.url);
      }
    } catch (err) {
      setError(err.message);
    }
  }, [isAdmin]);

  useEffect(() => {
    if (tab === 'about') onRefreshVersion?.();
    else loadAdminTab(tab);
  }, [tab, loadAdminTab, onRefreshVersion]);

  const selectTab = (k) => {
    setTab(k);
    setError('');
    if (navigate) navigate(k === 'account' ? '/settings' : `/settings?tab=${encodeURIComponent(k)}`, { replace: true });
  };

  const checkVersionNow = async () => {
    if (!isAdmin || checkingVersion) return;
    setCheckingVersion(true);
    setCheckStatus('');
    setError('');
    try {
      const updated = await api.post('/api/version/check', {});
      onVersionUpdated?.(updated);
      if (updated?.error) {
        setCheckStatus('');
      } else if (updated?.available && updated?.latest) {
        const msg = `${APP_NAME} ${updated.latest} is available.`;
        setCheckStatus(msg);
        onNotify?.(msg, 'info');
      } else {
        setCheckStatus('Up to date');
        onNotify?.('Up to date.', 'good');
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setCheckingVersion(false);
    }
  };

  const changePassword = async (e) => {
    e.preventDefault();
    setError('');
    setPwBusy(true);
    try {
      await api.post('/api/account/password', { current: curPw, password: newPw });
      setCurPw('');
      setNewPw('');
      onNotify?.('Password changed. Please sign in again.', 'good');
      await onRefreshState?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setPwBusy(false);
    }
  };

  const startTotp = async () => {
    setError('');
    setTotpBusy(true);
    try {
      const res = await api.post('/api/account/totp', {});
      setTotpSetup(res);
    } catch (err) {
      setError(err.message);
    } finally {
      setTotpBusy(false);
    }
  };

  const confirmTotp = async (e) => {
    e.preventDefault();
    setError('');
    setTotpBusy(true);
    try {
      await api.post('/api/account/totp/confirm', { code: totpCode.trim() });
      setTotpSetup(null);
      setTotpCode('');
      onNotify?.('Two-factor authentication enabled.', 'good');
      await onRefreshState?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setTotpBusy(false);
    }
  };

  const disableTotp = async (e) => {
    e.preventDefault();
    setError('');
    setTotpBusy(true);
    try {
      await api.del('/api/account/totp', { password: totpDisablePw });
      setTotpDisablePw('');
      onNotify?.('Two-factor authentication disabled.', 'good');
      await onRefreshState?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setTotpBusy(false);
    }
  };

  const addUser = async (e) => {
    e.preventDefault();
    setError('');
    try {
      const list = await api.post('/api/users', { name: newUserName.trim(), password: newUserPw, role: newUserRole });
      setUsers(list || []);
      setNewUserName('');
      setNewUserPw('');
      onNotify?.('User created.', 'good');
    } catch (err) {
      setError(err.message);
    }
  };

  const updateUser = async (name, body) => {
    setError('');
    try {
      const list = await api.put(`/api/users/${encodeURIComponent(name)}`, body);
      setUsers(list || []);
      onNotify?.(`Updated ${name}.`, 'good');
    } catch (err) {
      setError(err.message);
    }
  };

  const deleteUser = async (name) => {
    setError('');
    try {
      const list = await api.del(`/api/users/${encodeURIComponent(name)}`);
      setUsers(list || []);
      onNotify?.(`Deleted ${name}.`, 'good');
    } catch (err) {
      setError(err.message);
    }
  };

  const probeServer = async (e) => {
    e.preventDefault();
    setError('');
    setSrvTrust(false);
    setSrvProbe(null);
    try {
      const res = await api.post('/api/server/probe', { url: srvUrl.trim(), port: Number(srvPort) });
      setSrvProbe(res);
      setSrvPort(res.port || 22);
    } catch (err) {
      setError(err.message);
    }
  };

  const saveServer = async (e) => {
    e.preventDefault();
    if (!srvProbe || !srvTrust) return;
    setError('');
    try {
      const res = await api.post('/api/server', {
        url: srvProbe.url,
        port: Number(srvPort),
        certificate: srvProbe.certificate.fingerprint,
        hostKey: srvProbe.hostKey,
        password: srvRootPw,
      });
      setSrvRootPw('');
      setSrvProbe(null);
      onNotify?.(`Connected to ${res.name}.`, 'good');
      await loadAdminTab('server');
      await onRefreshState?.();
    } catch (err) {
      setError(err.message);
    }
  };

  const probePortainer = async (e) => {
    e.preventDefault();
    setError('');
    setPtTrust(false);
    setPtProbe(null);
    try {
      const res = await api.post('/api/portainer/probe', { url: ptUrl.trim() });
      setPtProbe(res);
    } catch (err) {
      setError(err.message);
    }
  };

  const savePortainer = async (e) => {
    e.preventDefault();
    if (!ptProbe || !ptTrust) return;
    setError('');
    try {
      const res = await api.post('/api/portainer', {
        url: ptProbe.url,
        token: ptToken,
        certificate: ptProbe.certificate.fingerprint,
      });
      setPortainer(res);
      setPtToken('');
      setPtProbe(null);
      onNotify?.('Portainer saved (read-only).', 'good');
    } catch (err) {
      setError(err.message);
    }
  };

  const removePortainer = async () => {
    setError('');
    try {
      await api.del('/api/portainer');
      setPortainer(null);
      onNotify?.('Portainer removed.', 'good');
    } catch (err) {
      setError(err.message);
    }
  };

  const tabs = [
    ['account', 'Account'],
    ['totp', 'Two-factor'],
    ...(isAdmin ? [['users', 'Users'], ['server', 'Server'], ['docker', 'Docker hosts'], ['portainer', 'Portainer']] : []),
    ['about', 'About'],
  ];

  const programInfo = formatProgramState(version?.program);
  const releaseUrl = safeExternalUrl(version?.url);
  const canUpdateSelf = Boolean(isAdmin && version?.available && version?.latest && version?.self?.ready);
  const showManualUpdate = Boolean(isAdmin && version?.available && version?.latest && !version?.self?.ready);

  return (
    <div>
      <div className="page-head">
        <div>
          <span className="eyebrow">System</span>
          <h1>Settings</h1>
          <p className="lede">Manage your account, two-factor authentication, users, and connected hosts.</p>
        </div>
      </div>

      <div className="tabs" role="tablist" aria-label="Settings tabs">
        {tabs.map(([k, lbl]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => selectTab(k)}>{lbl}</button>
        ))}
      </div>

      {error && <Banner tone="bad">{error}</Banner>}

      {tab === 'account' && (
        <div className="panel panel-narrow">
          <div className="panel-title">Change password</div>
          <p className="small muted" style={{ marginBottom: 14 }}>
            Signed in as <strong>{user.name}</strong> ({user.role}). Changing your password ends all active sessions.
          </p>
          <form className="field-stack" onSubmit={changePassword}>
            <div className="field"><label htmlFor="pw-cur">Current password</label><SecretInput id="pw-cur" value={curPw} onChange={(e) => setCurPw(e.target.value)} required /></div>
            <div className="field"><label htmlFor="pw-new">New password (10–200 chars)</label><SecretInput id="pw-new" value={newPw} onChange={(e) => setNewPw(e.target.value)} minLength={10} maxLength={200} required /></div>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="submit" className="btn primary" disabled={pwBusy}>{pwBusy ? 'Saving…' : 'Update password'}</button>
            </div>
          </form>
        </div>
      )}

      {tab === 'totp' && (
        <div className="panel panel-narrow">
          <div className="panel-title">
            <span>Two-factor authentication</span>
            <span className={`tag ${user.twoFactor ? 'good' : 'warn'}`}>{user.twoFactor ? 'Enabled' : 'Disabled'}</span>
          </div>

          {!user.twoFactor ? (
            !totpSetup ? (
              <div className="field-stack">
                <p className="small muted">Protect your account with a 6-digit TOTP authenticator app.</p>
                <div><button type="button" className="btn primary" disabled={totpBusy} onClick={startTotp}>Set up two-factor</button></div>
              </div>
            ) : (
              <form className="field-stack" onSubmit={confirmTotp}>
                <p className="small muted">Add this secret or URI to your authenticator app, then enter the 6-digit code to confirm.</p>
                <div className="field">
                  <label>Manual secret</label>
                  <div className="row">
                    <div className="fingerprint-box" style={{ flex: 1 }}>{totpSetup.secret}</div>
                    <CopyButton value={totpSetup.secret} label="Copy" onNotify={onNotify} />
                  </div>
                </div>
                <div className="field">
                  <label>otpauth URI</label>
                  <div className="row">
                    <div className="fingerprint-box" style={{ flex: 1 }}>{totpSetup.uri}</div>
                    <CopyButton value={totpSetup.uri} label="Copy" onNotify={onNotify} />
                  </div>
                </div>
                <div className="field" style={{ maxWidth: 220 }}>
                  <label htmlFor="totp-code">Verification code</label>
                  <input id="totp-code" type="text" inputMode="numeric" value={totpCode} onChange={(e) => setTotpCode(e.target.value)} placeholder="123456" required />
                </div>
                <div className="row">
                  <button type="submit" className="btn primary" disabled={totpBusy}>Confirm & enable</button>
                  <button type="button" className="btn" onClick={() => setTotpSetup(null)}>Cancel</button>
                </div>
              </form>
            )
          ) : (
            <form className="field-stack" onSubmit={disableTotp}>
              <p className="small muted">Enter your password to disable two-factor authentication.</p>
              <div className="field" style={{ maxWidth: 320 }}>
                <label htmlFor="totp-dis-pw">Password</label>
                <SecretInput id="totp-dis-pw" value={totpDisablePw} onChange={(e) => setTotpDisablePw(e.target.value)} required />
              </div>
              <div><button type="submit" className="btn danger" disabled={totpBusy}>Disable two-factor</button></div>
            </form>
          )}
        </div>
      )}

      {tab === 'users' && isAdmin && (
        <div className="card-grid">
          <div className="panel">
            <div className="panel-title">Users</div>
            <div className="table-wrap table-inline responsive-cards">
              <table className="t cards">
                <thead>
                  <tr>
                    <th>User</th>
                    <th>Role</th>
                    <th>2FA</th>
                    <th>Last seen</th>
                    <th className="r">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {users.map((u) => (
                    <tr key={u.name} className="no-chk">
                      <td className="mono" style={{ paddingLeft: 14 }}><strong>{u.name}</strong></td>
                      <td data-label="Role"><span className={`tag ${u.role === 'admin' ? 'accent' : ''}`}>{u.role}</span></td>
                      <td data-label="2FA"><span className={`tag ${u.twoFactor ? 'good' : ''}`}>{u.twoFactor ? 'On' : 'Off'}</span></td>
                      <td data-label="Last seen" className="small muted">{u.lastSeen ? fmtTime(u.lastSeen) : DASH}</td>
                      <td className="actions-cell" style={{ paddingRight: 14 }}>
                        <div className="row-actions">
                          <button type="button" className="btn sm" onClick={() => updateUser(u.name, { role: u.role === 'admin' ? 'viewer' : 'admin' })}>
                            Make {u.role === 'admin' ? 'viewer' : 'admin'}
                          </button>
                          {u.twoFactor && (
                            <button type="button" className="btn sm warn" onClick={() => updateUser(u.name, { resetTwoFactor: true })}>Reset 2FA</button>
                          )}
                          {u.name !== user.name && (
                            <button type="button" className="btn sm danger" onClick={() => deleteUser(u.name)}>Delete</button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="panel">
            <div className="panel-title">Add user</div>
            <form className="field-stack" onSubmit={addUser}>
              <div className="field-grid">
                <div className="field">
                  <label htmlFor="new-user-name">Username</label>
                  <input id="new-user-name" type="text" placeholder="username" value={newUserName} onChange={(e) => setNewUserName(e.target.value)} required />
                </div>
                <div className="field">
                  <label htmlFor="new-user-role">Role</label>
                  <select id="new-user-role" value={newUserRole} onChange={(e) => setNewUserRole(e.target.value)}>
                    <option value="viewer">viewer</option>
                    <option value="admin">admin</option>
                  </select>
                </div>
              </div>
              <div className="field" style={{ maxWidth: 380 }}>
                <label htmlFor="new-user-pw">Password (10+ chars)</label>
                <SecretInput id="new-user-pw" placeholder="password (10+ chars)" value={newUserPw} onChange={(e) => setNewUserPw(e.target.value)} minLength={10} required />
              </div>
              <div className="row">
                <button type="submit" className="btn primary">Add user</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {tab === 'server' && isAdmin && (
        <div className={server ? 'card-grid' : 'panel-wide'}>
          {server && (() => {
            const issues = serverIssueCount(overview, server.name, 'oci');
            return (
              <div className="panel">
                <div className="panel-title">
                  <span>Connected server</span>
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
                  <div><dt>Name</dt><dd className="mono">{orDash(server.name)}</dd></div>
                  <div><dt>URL</dt><dd className="mono small">{orDash(server.url)}</dd></div>
                  <div><dt>Allowed VMIDs</dt><dd className="mono small">{orDash(server.only)}</dd></div>
                  <div><dt>TLS fingerprint</dt><dd className="mono xs break-all">{orDash(server.certificate)}</dd></div>
                  <div><dt>SSH host key</dt><dd className="mono xs break-all">{orDash(server.hostKey)}</dd></div>
                </dl>
              </div>
            );
          })()}

          <div className={`panel ${server ? '' : 'review-narrow'}`}>
            <div className="panel-title">{server ? 'Reconnect or rotate host trust' : 'Connect Proxmox server'}</div>
            {!appState.secure && (
              <Banner tone="warn" title="Unencrypted connection (plain HTTP)">
                The root password travels unencrypted over the local network over plain HTTP.
              </Banner>
            )}
            <form className="inline-form" onSubmit={probeServer}>
              <div className="field">
                <label htmlFor="srv-settings-url">Proxmox API URL</label>
                <input id="srv-settings-url" type="url" value={srvUrl} onChange={(e) => setSrvUrl(e.target.value)} placeholder="https://192.0.2.5:8006" required />
              </div>
              <div className="field short">
                <label htmlFor="srv-settings-port">SSH port</label>
                <input id="srv-settings-port" type="number" min="1" max="65535" value={srvPort} onChange={(e) => setSrvPort(e.target.value)} required />
              </div>
              <button type="submit" className="btn">Probe fingerprints</button>
            </form>

            {srvProbe && (
              <form className="field-stack mt-16" onSubmit={saveServer}>
                <div className="field"><label>TLS fingerprint</label><div className="fingerprint-box">{srvProbe.certificate.fingerprint}</div></div>
                <div className="field"><label>SSH host key</label><div className="fingerprint-box">{srvProbe.hostKey}</div></div>
                <label className="ack-check">
                  <input type="checkbox" checked={srvTrust} onChange={(e) => setSrvTrust(e.target.checked)} />
                  <span>I confirm both fingerprints belong to this host.</span>
                </label>
                <div className="field" style={{ maxWidth: 380 }}>
                  <label htmlFor="srv-settings-pw">Root password (used once, never stored)</label>
                  <SecretInput id="srv-settings-pw" value={srvRootPw} onChange={(e) => setSrvRootPw(e.target.value)} required />
                </div>
                <div><button type="submit" className="btn primary" disabled={!srvTrust}>Connect server</button></div>
              </form>
            )}
          </div>
        </div>
      )}

      {tab === 'docker' && isAdmin && <DockerHosts overview={overview} onNotify={onNotify} onChanged={onRefreshState} />}

      {tab === 'portainer' && isAdmin && (
        <div className={portainer ? 'card-grid' : 'panel-wide'}>
          {portainer && (
            <div className="panel">
              <div className="panel-title">Connected Portainer (read-only)</div>
              <dl className="kv-list">
                <div><dt>URL</dt><dd className="mono">{portainer.url}</dd></div>
                <div><dt>TLS fingerprint</dt><dd className="mono xs break-all">{orDash(portainer.certificate)}</dd></div>
              </dl>
              <div className="card-foot">
                <span className="xs muted">Read-only access</span>
                <button type="button" className="btn sm danger" onClick={removePortainer}>Remove</button>
              </div>
            </div>
          )}

          <div className={`panel ${portainer ? '' : 'review-narrow'}`}>
            <div className="panel-title">{portainer ? 'Update Portainer' : 'Connect Portainer'}</div>
            <form className="inline-form" onSubmit={probePortainer}>
              <div className="field">
                <label htmlFor="pt-url">Portainer URL</label>
                <input id="pt-url" type="url" value={ptUrl} onChange={(e) => setPtUrl(e.target.value)} placeholder="https://192.0.2.20:9443" required />
              </div>
              <button type="submit" className="btn">Probe certificate</button>
            </form>
            {ptProbe && (
              <form className="field-stack mt-16" onSubmit={savePortainer}>
                <div className="field"><label>TLS fingerprint</label><div className="fingerprint-box">{ptProbe.certificate.fingerprint}</div></div>
                <label className="ack-check">
                  <input type="checkbox" checked={ptTrust} onChange={(e) => setPtTrust(e.target.checked)} />
                  <span>I trust this Portainer TLS certificate.</span>
                </label>
                <div className="field" style={{ maxWidth: 420 }}>
                  <label htmlFor="pt-token">Read-only API token</label>
                  <SecretInput id="pt-token" value={ptToken} onChange={(e) => setPtToken(e.target.value)} required />
                </div>
                <div><button type="submit" className="btn primary" disabled={!ptTrust}>Save Portainer</button></div>
              </form>
            )}
          </div>
        </div>
      )}
      {tab === 'about' && (
        <div className="card-grid">
          <div className="panel">
            <div className="panel-title">
              <span>{APP_NAME}</span>
              {version && (
                version.available && version.latest
                  ? <span className="tag accent">{version.latest} available</span>
                  : version.error
                    ? <span className="tag warn">Check failed</span>
                    : <span className="tag good">Up to date</span>
              )}
            </div>

            {version?.error && <Banner tone="warn">{version.error}</Banner>}

            <dl className="kv-list">
              <div><dt>Current version</dt><dd className="mono">{orDash(version?.current)}</dd></div>
              <div>
                <dt>Update checks</dt>
                <dd>{version ? (version.enabled ? `Checks every ${version.everyHours} hours` : 'Off') : DASH}</dd>
              </div>
              <div><dt>Last checked</dt><dd className="small muted">{version?.checkedAt ? fmtTime(version.checkedAt) : DASH}</dd></div>
              {version?.available && version?.latest && (
                <div><dt>Latest version</dt><dd className="mono"><strong>{version.latest}</strong></dd></div>
              )}
            </dl>

            {isAdmin && (
              <div className="row mt-16">
                <button type="button" className="btn" disabled={checkingVersion} onClick={checkVersionNow}>
                  <Icon.Refresh className={checkingVersion ? 'spin' : ''} />
                  {checkingVersion ? 'Checking…' : 'Check now'}
                </button>
                {checkStatus && (
                  <span className={`small ${version?.available ? 'muted' : ''}`} role="status">{checkStatus}</span>
                )}
              </div>
            )}

            {version?.available && version?.latest && (
              <div className="about-release mt-16">
                <div className="panel-title">
                  <span>What&apos;s new in {version.latest}</span>
                  {releaseUrl && (
                    <a className="about-link small" href={releaseUrl} target="_blank" rel="noopener noreferrer">
                      GitHub <Icon.External />
                    </a>
                  )}
                </div>
                <NotesBlock notes={version.notes} />

                {canUpdateSelf && (
                  <div className="row mt-16">
                    <button
                      type="button"
                      className="btn primary"
                      onClick={() => navigate(`/docker/${encodeURIComponent(version.self.host)}/${encodeURIComponent(version.self.name)}/review?tag=${encodeURIComponent(version.latest)}`)}
                    >
                      Update to {version.latest}
                    </button>
                  </div>
                )}

                {showManualUpdate && (
                  <div className="cmd-block mt-16">
                    <div className="cmd-block-head">
                      <span>Update manually</span>
                      <CopyButton value={MANUAL_UPDATE_CMD} label="Copy" className="cmd-copy-btn" onNotify={onNotify} />
                    </div>
                    <pre>{MANUAL_UPDATE_CMD}</pre>
                    <p className="small muted">First write <code>{`${NUCLEUS_IMAGE}:${version.latest}`}</code> as the image in <code>compose.yaml</code>.</p>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="about-side">
            <div className="panel">
              <div className="panel-title">
                <span>Proxmox program</span>
                {programInfo && <span className={`tag ${programInfo.tone}`}>{programInfo.label}</span>}
              </div>
              <dl className="kv-list">
                <div><dt>Version</dt><dd className="mono">{orDash(programInfo?.version)}</dd></div>
                <div><dt>Status</dt><dd>{programInfo ? programInfo.label : DASH}</dd></div>
              </dl>
              {programInfo?.error && (
                <div className="mt-12"><Banner tone={programInfo.tone === 'bad' ? 'bad' : 'warn'}>{programInfo.error}</Banner></div>
              )}
            </div>

            <div className="panel">
              <div className="panel-title">Credits</div>
              <dl className="kv-list">
                <div><dt>License</dt><dd>MIT license</dd></div>
                <div>
                  <dt>Source</dt>
                  <dd>
                    <a className="about-link" href={NUCLEUS_REPO_URL} target="_blank" rel="noopener noreferrer">
                      <span>GitHub</span><Icon.External />
                    </a>
                  </dd>
                </div>
                <div>
                  <dt>Third-party</dt>
                  <dd>
                    <a className="about-link" href={NUCLEUS_THIRD_PARTY_URL} target="_blank" rel="noopener noreferrer">
                      <span>THIRD_PARTY.md</span><Icon.External />
                    </a>
                  </dd>
                </div>
              </dl>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
