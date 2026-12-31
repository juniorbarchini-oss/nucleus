import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, setConnectionLostHandler, setUnauthorizedHandler } from './lib/api.js';
import { APP_NAME } from './lib/brand.js';
import { mergeOverview } from './lib/format.js';
import { createLiveBus } from './lib/live.js';
import { matchRoute, resolveLegacyRoute, usePathname } from './lib/router.js';
import {
  RESTART_POLL_MS, RESTART_TIMEOUT_MS, decideRestartStep, isSelfUpdateTarget,
  readSelfRestart, restartTargetUrl, writeSelfRestart,
} from './lib/version.js';
import { ErrorBoundary } from './components/ErrorBoundary.jsx';
import { RestartScreen } from './components/RestartScreen.jsx';
import { Shell } from './components/Shell.jsx';
import { ToastList, Banner } from './components/Ui.jsx';
import { SetupPage } from './pages/SetupPage.jsx';
import { LoginPage } from './pages/LoginPage.jsx';
import { HomePage } from './pages/HomePage.jsx';
import { ServerPage } from './pages/ServerPage.jsx';
import { StoragePage } from './pages/StoragePage.jsx';
import { UnusedPage } from './pages/UnusedPage.jsx';
import { AppsPage } from './pages/AppsPage.jsx';
import { StackPage } from './pages/StackPage.jsx';
import { ActivityPage } from './pages/ActivityPage.jsx';
import { UpdatesPage } from './pages/UpdatesPage.jsx';
import { DetailPage } from './pages/DetailPage.jsx';
import { DockerPage } from './pages/DockerPage.jsx';
import { DockerReviewPage } from './pages/DockerReviewPage.jsx';
import { ReviewPage } from './pages/ReviewPage.jsx';
import { OperationPage } from './pages/OperationPage.jsx';
import { OperationsPage } from './pages/OperationsPage.jsx';
import { ResourcesPage } from './pages/ResourcesPage.jsx';
import { NewAppPage } from './pages/NewAppPage.jsx';
import { AdoptPage } from './pages/AdoptPage.jsx';
import { SettingsPage } from './pages/SettingsPage.jsx';
import { SystemPage } from './pages/SystemPage.jsx';
import { systemDockerHost } from './lib/systems.js';

function readInitialTheme() {
  try {
    const saved = localStorage.getItem('oci-console-theme');
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {}
  return 'dark';
}

export function App() {
  const { pathname, search, navigate } = usePathname();
  const route = matchRoute(pathname);

  const [theme, setTheme] = useState(readInitialTheme);
  const [appState, setAppState] = useState(null);
  const [stateError, setStateError] = useState('');
  const [overview, setOverview] = useState(null);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [overviewError, setOverviewError] = useState('');
  const [storage, setStorage] = useState(null);
  const [storageError, setStorageError] = useState('');
  const [version, setVersion] = useState(null);
  const [selfRestart, setSelfRestart] = useState(() => readSelfRestart(typeof window !== 'undefined' ? window.sessionStorage : null));
  const [restartTimedOut, setRestartTimedOut] = useState(false);
  const selfRestartRef = useRef(selfRestart);
  selfRestartRef.current = selfRestart;
  const [toasts, setToasts] = useState([]);
  const liveBusRef = useRef(null);
  if (!liveBusRef.current) liveBusRef.current = createLiveBus();
  const liveBus = liveBusRef.current;

  useEffect(() => {
    document.title = APP_NAME;
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try { localStorage.setItem('oci-console-theme', theme); } catch {}
  }, [theme]);

  // Redirect legacy routes (e.g. /containers -> /, or single-Proxmox paths when unambiguous).
  const proxmoxServers = appState?.servers || overview?.servers || [];
  const legacyTarget = appState?.user && route.legacy ? resolveLegacyRoute(route, proxmoxServers) : null;
  useEffect(() => {
    const target = route.redirect || legacyTarget;
    if (target) navigate(target, { replace: true });
  }, [route.redirect, legacyTarget, navigate]);

  const notify = useCallback((message, tone = 'info') => {
    const id = `${Date.now()}-${Math.random()}`;
    setToasts((prev) => [...prev, { id, message, tone }]);
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 3400);
  }, []);

  const loadState = useCallback(async () => {
    setStateError('');
    try {
      const s = await api.get('/api/state');
      setAppState(s);
      return s;
    } catch (err) {
      setStateError(err.message);
      return null;
    }
  }, []);

  const era = useRef(0);
  const storageReq = useRef(0); // prevents late /api/storage responses from overwriting newer ones
  const forget = useCallback(() => {
    era.current += 1;
    storageReq.current += 1;
    setOverview(null);
    setOverviewError('');
    setStorage(null);
    setStorageError('');
    setVersion(null);
  }, []);

  const updateSelfRestart = useCallback((next) => {
    selfRestartRef.current = next;
    setSelfRestart(next);
    if (typeof window !== 'undefined') writeSelfRestart(window.sessionStorage, next);
  }, []);

  const beginSelfRestartWatch = useCallback(({ opId, host, name, fromVersion }) => {
    const cur = selfRestartRef.current;
    if (cur && cur.opId === opId) return;
    setRestartTimedOut(false);
    updateSelfRestart({ opId, host: host || '', name: name || '', fromVersion: fromVersion || null, startedAt: Date.now(), restarting: false });
  }, [updateSelfRestart]);

  const enterRestarting = useCallback(() => {
    const cur = selfRestartRef.current;
    if (!cur || cur.restarting) return;
    setRestartTimedOut(false);
    updateSelfRestart({ ...cur, startedAt: Date.now(), restarting: true });
  }, [updateSelfRestart]);

  const finishSelfRestartWatch = useCallback((opId) => {
    const cur = selfRestartRef.current;
    if (!cur || (opId && cur.opId !== opId)) return;
    setRestartTimedOut(false);
    updateSelfRestart(null);
  }, [updateSelfRestart]);

  const loadVersion = useCallback(async () => {
    const mine = era.current;
    try {
      const data = await api.get('/api/version');
      if (mine === era.current) setVersion(data);
    } catch {}
  }, []);

  const loadOverview = useCallback(async () => {
    const mine = era.current;
    setOverviewLoading(true);
    setOverviewError('');
    try {
      const data = await api.get('/api/overview');
      if (mine === era.current) setOverview((prev) => mergeOverview(prev, data));
    } catch (err) {
      if (mine === era.current) setOverviewError(err.message);
    } finally {
      setOverviewLoading(false);
    }
  }, []);

  const loadStorage = useCallback(async () => {
    const mine = era.current;
    const reqId = ++storageReq.current;
    try {
      const data = await api.get('/api/storage');
      if (mine === era.current && reqId === storageReq.current) {
        setStorage(data);
        setStorageError('');
      }
    } catch (err) {
      if (mine === era.current && reqId === storageReq.current) {
        setStorageError(err.message || 'Could not load storage measurements.');
      }
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAppState((prev) => (prev ? { ...prev, user: null, servers: [], docker: 0 } : prev));
      forget();
    });
    // An error may also be about a server, not the console: only its own silence is a restart.
    setConnectionLostHandler(() => {
      if (!selfRestartRef.current || selfRestartRef.current.restarting) return;
      fetch('/api/health', { cache: 'no-store', signal: AbortSignal.timeout(5000) }).then((res) => { if (!res.ok) enterRestarting(); }, enterRestarting);
    });
    loadState();
    return () => setConnectionLostHandler(null);
  }, [loadState, forget, enterRestarting]);

  useEffect(() => {
    if (!appState?.user) {
      setVersion(null);
      return;
    }
    loadVersion();
  }, [appState?.user?.name, loadVersion]);

  // Also watch active self-updates (and restarts of Nucleus's own Docker host) reported via overview.
  useEffect(() => {
    const active = overview?.docker?.find((a) => a.self && a.operation && !a.operation.outcome);
    if (active && isSelfUpdateTarget({ ...active.operation, app: { host: active.host, name: active.name }, containers: [active.name] }, overview, version)) {
      beginSelfRestartWatch({ opId: active.operation.id, host: active.host, name: active.name, fromVersion: version?.current ?? null });
      return;
    }
    const selfHost = version?.self?.host;
    if (selfHost && Array.isArray(overview?.systems)) {
      const restartingSelf = overview.systems.find(
        (s) => s.host === selfHost && s.operation?.kind === 'system-restart' && !s.operation.outcome,
      );
      if (restartingSelf) {
        beginSelfRestartWatch({ opId: restartingSelf.operation.id, host: selfHost, name: version.self.name || selfHost, fromVersion: version?.current ?? null });
      }
    }
  }, [overview, version, beginSelfRestartWatch]);

  // Poll /api/health while Nucleus is restarting; reload to the operation result once it responds.
  useEffect(() => {
    if (!selfRestart?.restarting || restartTimedOut) return undefined;
    let cancelled = false;
    let timer = null;

    const checkHealth = async () => {
      let healthy = false;
      try {
        const res = await fetch('/api/health', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
        healthy = res.ok;
      } catch {
        healthy = false;
      }
      if (cancelled) return;
      const step = decideRestartStep({
        startedAt: selfRestartRef.current?.startedAt ?? selfRestart.startedAt,
        now: Date.now(),
        healthy,
        timeoutMs: RESTART_TIMEOUT_MS,
      });
      if (step === 'reload') {
        const target = restartTargetUrl(selfRestartRef.current?.opId);
        updateSelfRestart(null);
        window.location.assign(target);
        return;
      }
      if (step === 'timeout') {
        setRestartTimedOut(true);
        return;
      }
      timer = setTimeout(checkHealth, RESTART_POLL_MS);
    };

    timer = setTimeout(checkHealth, RESTART_POLL_MS);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [selfRestart?.restarting, selfRestart?.startedAt, restartTimedOut, updateSelfRestart]);

  const checkRestartAgain = useCallback(() => {
    const cur = selfRestartRef.current;
    if (!cur) return;
    setRestartTimedOut(false);
    updateSelfRestart({ ...cur, startedAt: Date.now(), restarting: true });
  }, [updateSelfRestart]);

  const anything = Boolean(appState?.servers?.length || appState?.docker);

  useEffect(() => {
    if (!appState?.user || !anything) {
      forget();
      return undefined;
    }
    loadOverview();
    loadStorage();

    let hasOpened = false;
    let es = null;
    const follow = () => {
      es?.close();
      es = null;
      if (document.visibilityState === 'hidden') return;
      es = new EventSource('/api/live');
      listen(es);
    };
    const listen = (source) => {
      source.addEventListener('open', () => {
        if (hasOpened) {
          loadState();
          loadOverview();
          loadStorage();
          loadVersion();
          liveBus.emit('reconnected', null);
        } else {
          hasOpened = true;
        }
      });
      source.addEventListener('error', async () => {
        if (!selfRestartRef.current || selfRestartRef.current.restarting) return;
        try {
          const res = await fetch('/api/health', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
          if (!res.ok) enterRestarting();
        } catch {
          enterRestarting();
        }
      });
      source.addEventListener('overview', (ev) => {
        try {
          const data = JSON.parse(ev.data);
          setOverview((prev) => mergeOverview(prev, data));
          setOverviewError('');
        } catch {}
      });
      source.addEventListener('operation', (ev) => {
        try {
          liveBus.emit('operation', JSON.parse(ev.data));
        } catch {}
      });
      source.addEventListener('log', (ev) => {
        try {
          liveBus.emit('log', JSON.parse(ev.data));
        } catch {}
      });
    };
    follow();
    document.addEventListener('visibilitychange', follow);
    return () => {
      document.removeEventListener('visibilitychange', follow);
      es?.close();
    };
  }, [appState?.user?.name, anything, loadOverview, loadStorage, loadVersion, loadState, forget, enterRestarting, liveBus]);

  // Pages that display storage measurements.
  const STORAGE_PAGES = new Set(['home', 'server', 'storage', 'apps', 'stack', 'detail', 'docker']);
  const needsStorage = Boolean(appState?.user && anything && STORAGE_PAGES.has(route.page));
  const anyActivelyMeasuring = Boolean(storage?.servers?.some((s) => s.measuring === true));

  // Fetch /api/storage on entering any storage-using page.
  useEffect(() => {
    if (!needsStorage) return;
    loadStorage();
  }, [needsStorage, route.page, route.id, route.server, route.project, route.vmid, route.host, route.name, loadStorage]);

  // Poll every 3s ONLY while a server is actively measuring; otherwise refresh every 60s while visible.
  useEffect(() => {
    if (!needsStorage) return undefined;
    const intervalMs = anyActivelyMeasuring ? 3000 : 60000;
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') loadStorage();
    }, intervalMs);
    return () => clearInterval(timer);
  }, [needsStorage, anyActivelyMeasuring, loadStorage]);

  const handleLogout = async () => {
    try {
      await api.post('/api/logout', {});
    } catch {}
    forget();
    await loadState();
    navigate('/login', { replace: true });
  };

  if (selfRestart?.restarting) {
    return (
      <>
        <RestartScreen
          name={selfRestart.name || version?.self?.name}
          startedAt={selfRestart.startedAt}
          timedOut={restartTimedOut}
          onCheckAgain={checkRestartAgain}
          onNotify={notify}
        />
        <ToastList toasts={toasts} />
      </>
    );
  }

  if (stateError && !appState) {
    return (
      <div className="login-screen">
        <div className="signin-card">
          <h1>{APP_NAME}</h1>
          <Banner tone="bad" title="Cannot reach console">{stateError}</Banner>
          <button type="button" className="btn primary" onClick={loadState}>Retry</button>
        </div>
      </div>
    );
  }

  if (!appState) {
    return (
      <div className="login-screen">
        <div className="signin-card">
          <div className="skel h24" style={{ width: '55%' }} />
          <div className="skel h44" />
        </div>
      </div>
    );
  }

  if (appState.setup || (appState.user?.role === 'admin' && !appState.servers?.some((s) => s.connected) && route.page === 'setup')) {
    return (
      <>
        <SetupPage
          appState={appState}
          theme={theme}
          onToggleTheme={setTheme}
          onNotify={notify}
          onComplete={async () => {
            await loadState();
            navigate('/', { replace: true });
          }}
        />
        <ToastList toasts={toasts} />
      </>
    );
  }

  if (!appState.user) {
    return (
      <>
        <LoginPage
          theme={theme}
          onToggleTheme={setTheme}
          onSignedIn={async () => {
            const s = await loadState();
            if (s?.user?.role === 'admin' && !s.servers?.length && !s.docker) navigate('/setup', { replace: true });
            else navigate(route.page === 'login' || route.page === 'setup' ? '/' : pathname, { replace: true });
          }}
        />
        <ToastList toasts={toasts} />
      </>
    );
  }

  let body;
  if (route.legacy || route.redirect) {
    body = null;
  } else if (route.page === 'home') {
    body = (
      <HomePage
        overview={overview}
        storage={storage}
        version={version}
        user={appState.user}
        loading={overviewLoading}
        error={overviewError}
        onRefresh={loadOverview}
        navigate={navigate}
      />
    );
  } else if (route.page === 'server') {
    body = (
      <ServerPage
        id={route.id}
        overview={overview}
        overviewError={overviewError}
        onRefreshOverview={loadOverview}
        storage={storage}
        version={version}
        user={appState.user}
        onNotify={notify}
        navigate={navigate}
      />
    );
  } else if (route.page === 'storage') {
    body = (
      <StoragePage
        id={route.id}
        overview={overview}
        overviewError={overviewError}
        onRefreshOverview={loadOverview}
        storage={storage}
        storageError={storageError}
        onRefreshStorage={loadStorage}
        user={appState.user}
        navigate={navigate}
        onNotify={notify}
      />
    );
  } else if (route.page === 'unused') {
    body = (
      <UnusedPage
        overview={overview}
        storage={storage}
        onRefreshStorage={loadStorage}
        user={appState.user}
        navigate={navigate}
        onNotify={notify}
      />
    );
  } else if (route.page === 'apps') {
    body = (
      <AppsPage
        id={route.id}
        overview={overview}
        overviewError={overviewError}
        onRefreshOverview={loadOverview}
        storage={storage}
        user={appState.user}
        navigate={navigate}
      />
    );
  } else if (route.page === 'stack') {
    body = (
      <StackPage
        id={route.id}
        project={route.project}
        overview={overview}
        overviewError={overviewError}
        onRefreshOverview={loadOverview}
        storage={storage}
        user={appState.user}
        navigate={navigate}
      />
    );
  } else if (route.page === 'activity') {
    body = (
      <ActivityPage
        id={route.id}
        overview={overview}
        overviewError={overviewError}
        onRefreshOverview={loadOverview}
        liveBus={liveBus}
        navigate={navigate}
      />
    );
  } else if (route.page === 'updates') {
    body = (
      <UpdatesPage
        overview={overview}
        overviewError={overviewError}
        user={appState.user}
        version={version}
        onRefresh={loadOverview}
        onVersionUpdated={setVersion}
        navigate={navigate}
        onNotify={notify}
      />
    );
  } else if (route.page === 'detail') {
    body = (
      <DetailPage
        key={`${route.server}/${route.vmid}`}
        server={route.server}
        vmid={route.vmid}
        overview={overview}
        storage={storage}
        user={appState.user}
        navigate={navigate}
        onNotify={notify}
        onRefreshOverview={loadOverview}
      />
    );
  } else if (route.page === 'system') {
    body = (
      <SystemPage
        key={route.system}
        systemId={route.system}
        overview={overview}
        version={version}
        user={appState.user}
        navigate={navigate}
        onNotify={notify}
        onRefreshOverview={loadOverview}
      />
    );
  } else if (route.page === 'docker') {
    body = (
      <DockerPage
        key={`${route.host}/${route.name}`}
        host={route.host}
        name={route.name}
        overview={overview}
        storage={storage}
        user={appState.user}
        navigate={navigate}
        onNotify={notify}
        onRefreshOverview={loadOverview}
      />
    );
  } else if (route.page === 'docker-review') {
    const qp = new URLSearchParams(search);
    const save = qp.get('save');
    const tag = qp.get('tag');
    const isSelf = Boolean(
      (version?.self?.host === route.host && version?.self?.name === route.name)
      || overview?.docker?.some((a) => a.self && a.host === route.host && a.name === route.name),
    );
    body = (
      <DockerReviewPage
        key={`${route.host}/${route.name}/${save || ''}/${tag || ''}`}
        host={route.host}
        name={route.name}
        save={save}
        tag={tag}
        isSelf={isSelf}
        version={version}
        user={appState.user}
        navigate={navigate}
        onNotify={notify}
        onStartSelfRestart={beginSelfRestartWatch}
      />
    );
  } else if (route.page === 'review') {
    body = <ReviewPage key={`${route.server}/${route.vmid}`} server={route.server} vmid={route.vmid} overview={overview} user={appState.user} navigate={navigate} onNotify={notify} />;
  } else if (route.page === 'operation') {
    body = (
      <OperationPage
        opId={route.id}
        overview={overview}
        version={version}
        liveBus={liveBus}
        user={appState.user}
        navigate={navigate}
        onNotify={notify}
        onRefreshOverview={loadOverview}
        onSelfOpSeen={(info) => beginSelfRestartWatch(info)}
        onSelfOpDone={finishSelfRestartWatch}
        isSystemSelfHost={(sysId) => Boolean(version?.self?.host && systemDockerHost(sysId) === version.self.host)}
      />
    );
  } else if (route.page === 'operations') {
    body = <OperationsPage overview={overview} liveBus={liveBus} navigate={navigate} />;
  } else if (route.page === 'resources') {
    body = <ResourcesPage overview={overview} />;
  } else if (route.page === 'new') {
    body = <NewAppPage servers={overview?.servers || appState.servers || []} search={search} user={appState.user} navigate={navigate} onNotify={notify} />;
  } else if (route.page === 'adopt') {
    body = <AdoptPage servers={overview?.servers || appState.servers || []} search={search} user={appState.user} navigate={navigate} onNotify={notify} onRefreshOverview={loadOverview} />;
  } else if (route.page === 'settings') {
    body = (
      <SettingsPage
        appState={appState}
        overview={overview}
        user={appState.user}
        search={search}
        navigate={navigate}
        version={version}
        onRefreshVersion={loadVersion}
        onVersionUpdated={setVersion}
        onNotify={notify}
        onRefreshState={loadState}
      />
    );
  } else {
    body = (
      <Banner tone="info" title="Page not found" action={<button type="button" className="btn sm" onClick={() => navigate('/')}>Servers</button>}>
        There is no page at <span className="mono">{pathname}</span>.
      </Banner>
    );
  }

  return (
    <>
      <Shell
        route={route}
        navigate={navigate}
        user={appState.user}
        overview={overview}
        storage={storage}
        version={version}
        theme={theme}
        onToggleTheme={setTheme}
        onLogout={handleLogout}
      >
        {!anything && route.page !== 'settings' && (
          <Banner
            tone="warn"
            title="No Proxmox server connected"
            action={appState.user.role === 'admin' && <button type="button" className="btn sm primary" onClick={() => navigate('/setup')}>Connect host</button>}
          >
            Connect a Proxmox VE host to manage OCI containers, or add a Docker host in Settings.
          </Banner>
        )}
        <ErrorBoundary resetKey={`${pathname}${search}`}>
          {body}
        </ErrorBoundary>
      </Shell>
      <ToastList toasts={toasts} />
    </>
  );
}
