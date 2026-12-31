// Minimal History API router so real paths (/servers/proxmox/storage, /servers/docker/media/stacks/immich, /apps/9901) survive reloads.
import { useCallback, useEffect, useState } from 'react';

export function usePathname() {
  const [loc, setLoc] = useState(() => ({
    pathname: window.location.pathname || '/',
    search: window.location.search || '',
  }));

  useEffect(() => {
    const onPop = () => setLoc({
      pathname: window.location.pathname || '/',
      search: window.location.search || '',
    });
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const navigate = useCallback((to, { replace = false } = {}) => {
    const url = new URL(to, window.location.origin);
    if (replace) window.history.replaceState({}, '', url.pathname + url.search);
    else window.history.pushState({}, '', url.pathname + url.search);
    setLoc({ pathname: url.pathname, search: url.search });
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, []);

  return { pathname: loc.pathname, search: loc.search, navigate };
}

function safeDecode(segment) {
  try {
    const decoded = decodeURIComponent(segment);
    if (!decoded || decoded.includes('/') || decoded === '.' || decoded === '..') return null;
    return decoded;
  } catch {
    return null;
  }
}

export function matchRoute(pathname) {
  const clean = (pathname || '/').replace(/\/+$/, '') || '/';
  if (clean === '/') return { page: 'home' };
  if (clean === '/containers') return { page: 'home', redirect: '/' };
  if (clean === '/updates') return { page: 'updates' };
  if (clean === '/unused') return { page: 'unused' };
  if (clean === '/resources') return { page: 'resources' };
  if (clean === '/new') return { page: 'new' };
  if (clean === '/adopt') return { page: 'adopt' };
  if (clean === '/operations') return { page: 'operations' };
  if (clean === '/settings') return { page: 'settings' };
  if (clean === '/setup') return { page: 'setup' };
  if (clean === '/login') return { page: 'login' };

  // Canonical Proxmox server routes: /servers/proxmox/:server and subpages
  const pveAppReview = clean.match(/^\/servers\/proxmox\/([^/]+)\/apps\/(\d+)\/review$/);
  if (pveAppReview) {
    const server = safeDecode(pveAppReview[1]);
    if (server) return { page: 'review', server, vmid: Number(pveAppReview[2]) };
    return { page: 'notfound' };
  }
  const pveApp = clean.match(/^\/servers\/proxmox\/([^/]+)\/apps\/(\d+)$/);
  if (pveApp) {
    const server = safeDecode(pveApp[1]);
    if (server) return { page: 'detail', server, vmid: Number(pveApp[2]) };
    return { page: 'notfound' };
  }
  const pveSub = clean.match(/^\/servers\/proxmox\/([^/]+)\/(storage|apps|activity)$/);
  if (pveSub) {
    const server = safeDecode(pveSub[1]);
    if (server && !['storage', 'apps', 'activity'].includes(server)) {
      return { page: pveSub[2], id: `proxmox/${server}`, server };
    }
    return { page: 'notfound' };
  }
  const pveSrv = clean.match(/^\/servers\/proxmox\/([^/]+)$/);
  if (pveSrv) {
    const server = safeDecode(pveSrv[1]);
    if (server) {
      if (['storage', 'apps', 'activity'].includes(server)) {
        return { page: server, legacy: true, sub: server };
      }
      return { page: 'server', id: `proxmox/${server}`, server };
    }
    return { page: 'notfound' };
  }

  // Legacy single-Proxmox routes: resolved in App.jsx only when exactly one Proxmox server exists.
  if (clean === '/servers/proxmox') return { page: 'server', legacy: true, sub: null };

  const dockerStack = clean.match(/^\/servers\/docker\/([^/]+)\/stacks\/([^/]+)$/);
  if (dockerStack) {
    const host = safeDecode(dockerStack[1]);
    const project = safeDecode(dockerStack[2]);
    if (host && project) return { page: 'stack', id: `docker/${host}`, host, project };
    return { page: 'notfound' };
  }

  const dockerUnused = clean.match(/^\/servers\/docker\/([^/]+)\/unused$/);
  if (dockerUnused) return { page: 'unused', redirect: '/unused' };

  const dockerSub = clean.match(/^\/servers\/docker\/([^/]+)\/(storage|apps|activity)$/);
  if (dockerSub) {
    const host = safeDecode(dockerSub[1]);
    if (host) return { page: dockerSub[2], id: `docker/${host}`, host };
    return { page: 'notfound' };
  }

  const dockerSrv = clean.match(/^\/servers\/docker\/([^/]+)$/);
  if (dockerSrv) {
    const host = safeDecode(dockerSrv[1]);
    if (host) return { page: 'server', id: `docker/${host}`, host };
    return { page: 'notfound' };
  }

  const review = clean.match(/^\/apps\/(\d+)\/review$/);
  if (review) return { page: 'review', legacy: true, vmid: Number(review[1]) };

  const app = clean.match(/^\/apps\/(\d+)$/);
  if (app) return { page: 'detail', legacy: true, vmid: Number(app[1]) };

  const dockerReview = clean.match(/^\/docker\/([a-z][a-z0-9-]*)\/([A-Za-z0-9][\w.-]*)\/review$/);
  if (dockerReview) return { page: 'docker-review', host: dockerReview[1], name: dockerReview[2] };

  const docker = clean.match(/^\/docker\/([a-z][a-z0-9-]*)\/([A-Za-z0-9][\w.-]*)$/);
  if (docker) return { page: 'docker', host: docker[1], name: docker[2] };

  const op = clean.match(/^\/operations\/([a-z0-9_-]+)$/i);
  if (op) return { page: 'operation', id: op[1] };

  const sys = clean.match(/^\/systems\/([^/]+)$/);
  if (sys) {
    const system = safeDecode(sys[1]);
    if (system) return { page: 'system', system };
    return { page: 'notfound' };
  }

  return { page: 'notfound' };
}

// Redirect legacy single-Proxmox URLs only when there is exactly one Proxmox server;
// otherwise send to Home rather than guessing which server the user meant.
export function resolveLegacyRoute(route, servers = []) {
  if (!route?.legacy) return null;
  if (!Array.isArray(servers) || servers.length !== 1 || !servers[0]?.id) return '/';
  const server = encodeURIComponent(servers[0].id);
  if (route.page === 'detail') return `/servers/proxmox/${server}/apps/${route.vmid}`;
  if (route.page === 'review') return `/servers/proxmox/${server}/apps/${route.vmid}/review`;
  if (route.sub) return `/servers/proxmox/${server}/${route.sub}`;
  return `/servers/proxmox/${server}`;
}
