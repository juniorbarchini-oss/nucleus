import React from 'react';
import { APP_NAME } from '../lib/brand.js';
import { buildServerEntries } from '../lib/servers.js';
import { systemsPendingCount } from '../lib/systems.js';
import { storageUnusedCount } from '../lib/unused.js';
import { BrandLogo, BrandWatermark, Icon } from './Icons.jsx';

export function ThemeToggle({ theme, onToggleTheme }) {
  return (
    <div className="theme-toggle" role="group" aria-label="Color theme">
      <button
        type="button"
        className={theme === 'light' ? 'active' : ''}
        aria-pressed={theme === 'light'}
        onClick={() => onToggleTheme('light')}
      >
        <Icon.Sun /> Light
      </button>
      <button
        type="button"
        className={theme === 'dark' ? 'active' : ''}
        aria-pressed={theme === 'dark'}
        onClick={() => onToggleTheme('dark')}
      >
        <Icon.Moon /> Dark
      </button>
    </div>
  );
}

export function Shell({ route, navigate, user, overview, storage, version, theme, onToggleTheme, onLogout, children }) {
  const isAdmin = user?.role === 'admin';
  const entries = buildServerEntries(overview);
  const updateCount = entries.reduce((sum, e) => sum + e.updates + e.manualUpdates, 0) + systemsPendingCount(overview?.systems);
  const unusedCount = isAdmin ? storageUnusedCount(storage) : 0;
  const allApps = [...(overview?.apps || []), ...(overview?.docker || [])];
  const activeSysOp = (overview?.systems || []).find((s) => s.operation && !s.operation.outcome)?.operation || null;
  const activeOp = allApps.find((a) => a.operation && !a.operation.outcome)?.operation || activeSysOp;
  const attentionCount = allApps.filter((a) => a.operation?.outcome === 'needs-attention' && !a.operation?.resolved).length;
  const currentVersion = version?.current || null;
  const showVersionNotice = Boolean(isAdmin && version?.available && version?.latest);

  const navTo = (to) => (e) => {
    e.preventDefault();
    navigate(to);
  };

  const isOn = (key) => {
    if (key === 'servers') return ['home', 'server', 'storage', 'apps', 'stack', 'activity', 'detail', 'docker', 'system', 'new', 'adopt', 'resources'].includes(route.page);
    if (key === 'updates') return ['updates', 'review', 'docker-review'].includes(route.page);
    if (key === 'operations') return ['operations', 'operation'].includes(route.page);
    return route.page === key;
  };

  return (
    <div className="p3-shell">
      <BrandWatermark />
      <div className="p3-wrap">
        <header className="p3-top">
          <a className="p3-brand" href="/" onClick={navTo('/')}>
            <BrandLogo />
            <span className="p3-brand-text">
              <span className="p3-brand-name">{APP_NAME}</span>
              {currentVersion && <span className="p3-brand-ver">Ver. {currentVersion}</span>}
            </span>
          </a>

          <nav className="p3-nav" aria-label="Main navigation">
            <a className="p3-nav-link" href="/" aria-current={isOn('servers') ? 'page' : undefined} onClick={navTo('/')}>
              Servers
            </a>
            <a className="p3-nav-link" href="/updates" aria-current={isOn('updates') ? 'page' : undefined} onClick={navTo('/updates')}>
              Updates
              {updateCount > 0 && <span className="pill warn p3-nav-pill">{updateCount}</span>}
            </a>
            {isAdmin && (
              <a className="p3-nav-link" href="/unused" aria-current={isOn('unused') ? 'page' : undefined} onClick={navTo('/unused')}>
                Unused
                {unusedCount > 0 && <span className="pill p3-nav-pill">{unusedCount}</span>}
              </a>
            )}
            <a className="p3-nav-link" href="/operations" aria-current={isOn('operations') ? 'page' : undefined} onClick={navTo('/operations')}>
              Activity
              {activeOp ? (
                <span className="pill info p3-nav-pill">Live</span>
              ) : attentionCount > 0 ? (
                <span className="pill bad p3-nav-pill">{attentionCount}</span>
              ) : null}
            </a>
            <a className="p3-nav-link" href="/settings" aria-current={isOn('settings') ? 'page' : undefined} onClick={navTo('/settings')}>
              Settings
            </a>
          </nav>

          {showVersionNotice && (
            <a
              className="version-notice"
              href="/settings?tab=about"
              onClick={navTo('/settings?tab=about')}
            >
              <Icon.Updates width="13" height="13" />
              <span>{APP_NAME} {version.latest} is available</span>
            </a>
          )}

          <div className="p3-top-right">
            <ThemeToggle theme={theme} onToggleTheme={onToggleTheme} />
            {user && (
              <div className="p3-user">
                <span className="p3-user-name" title={`${user.name} (${user.role})`}>{user.name}</span>
                <button type="button" className="btn sm ghost" onClick={onLogout} title="Sign out" aria-label="Sign out">
                  <Icon.Logout />
                </button>
              </div>
            )}
          </div>
        </header>

        <main className="p3-main">{children}</main>
      </div>
    </div>
  );
}
