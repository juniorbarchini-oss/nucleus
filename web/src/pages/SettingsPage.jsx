import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api.js';
import { APP_NAME } from '../lib/brand.js';
import { DASH, fmtTime, orDash } from '../lib/format.js';
import {
  MANUAL_UPDATE_CMD, NUCLEUS_IMAGE, NUCLEUS_REPO_URL, NUCLEUS_THIRD_PARTY_URL,
  formatProgramState, parseNotes, safeExternalUrl, selfUpdateRoute,
} from '../lib/version.js';
import { AgentsTab } from '../components/AgentsTab.jsx';
import { DockerHosts } from '../components/DockerHosts.jsx';
import { NotificationsTab } from '../components/NotificationsTab.jsx';
import { ProxmoxServers } from '../components/ProxmoxServers.jsx';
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

const ADMIN_TABS = new Set(['users', 'server', 'docker', 'notifications', 'agents']);
const ALL_TABS = new Set(['account', 'totp', 'users', 'server', 'docker', 'notifications', 'agents', 'about']);

function tabFromSearch(search, isAdmin) {
  const raw = new URLSearchParams(search || '').get('tab');
  if (raw && ALL_TABS.has(raw) && (isAdmin || !ADMIN_TABS.has(raw))) return raw;
  return 'account';
}

export function SettingsPage({ overview, user, search, navigate, version, onRefreshVersion, onVersionUpdated, onNotify, onRefreshState }) {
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

  const [error, setError] = useState('');

  const loadAdminTab = useCallback(async (t) => {
    if (!isAdmin) return;
    setError('');
    try {
      if (t === 'users') {
        const list = await api.get('/api/users');
        setUsers(list || []);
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

  const tabs = [
    ['account', 'Account'],
    ['totp', 'Two-factor'],
    ...(isAdmin ? [['users', 'Users'], ['server', 'Servers'], ['docker', 'Docker hosts'], ['notifications', 'Notifications'], ['agents', 'AI agents']] : []),
    ['about', 'About'],
  ];

  const programEntries = Object.entries(version?.programs || {}).map(([id, prog]) => ({
    id,
    name: (overview?.servers || []).find((s) => s.id === id)?.name || id,
    info: formatProgramState(prog),
  }));
  const programInfo = programEntries.length === 1 ? programEntries[0].info : null;
  const releaseUrl = safeExternalUrl(version?.url);
  const updateHref = selfUpdateRoute(version);
  const canUpdateSelf = Boolean(isAdmin && version?.available && version?.latest && version?.self?.ready && updateHref);
  const showManualUpdate = Boolean(isAdmin && version?.available && version?.latest && !version?.self?.ready);

  return (
    <div>
      <div className="page-head">
        <div>
          <span className="eyebrow">System</span>
          <h1>Settings</h1>
          <p className="lede">Manage your account, two-factor authentication, users, connected hosts, and AI agents.</p>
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
        <ProxmoxServers overview={overview} onNotify={onNotify} onChanged={onRefreshState} />
      )}

      {tab === 'docker' && isAdmin && <DockerHosts overview={overview} onNotify={onNotify} onChanged={onRefreshState} />}

      {tab === 'notifications' && isAdmin && <NotificationsTab onNotify={onNotify} />}

      {tab === 'agents' && isAdmin && <AgentsTab onNotify={onNotify} />}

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
                      onClick={() => navigate(updateHref)}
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
            {programEntries.length > 1 ? (
              <div className="panel">
                <div className="panel-title"><span>Proxmox programs</span></div>
                <dl className="kv-list">
                  {programEntries.map(({ id, name, info }) => (
                    <div key={id}>
                      <dt>{name}</dt>
                      <dd className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                        <span className="mono">{orDash(info?.version)}</span>
                        {info && <span className={`tag ${info.tone}`}>{info.label}</span>}
                        {info?.error && <span className="small muted">{info.error}</span>}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
            ) : (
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
            )}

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
