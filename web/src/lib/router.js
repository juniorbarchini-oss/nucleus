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

  // Canonical server routes keyed by kind: /servers/proxmox and /servers/docker/:host
  if (clean === '/servers/proxmox') return { page: 'server', id: 'proxmox' };
  const pveSub = clean.match(/^\/servers\/proxmox\/(storage|apps|activity)$/);
  if (pveSub) return { page: pveSub[1], id: 'proxmox' };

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
  if (review) return { page: 'review', vmid: Number(review[1]) };

  const app = clean.match(/^\/apps\/(\d+)$/);
  if (app) return { page: 'detail', vmid: Number(app[1]) };

  const dockerReview = clean.match(/^\/docker\/([a-z][a-z0-9-]*)\/([A-Za-z0-9][\w.-]*)\/review$/);
  if (dockerReview) return { page: 'docker-review', host: dockerReview[1], name: dockerReview[2] };

  const docker = clean.match(/^\/docker\/([a-z][a-z0-9-]*)\/([A-Za-z0-9][\w.-]*)$/);
  if (docker) return { page: 'docker', host: docker[1], name: docker[2] };

  const op = clean.match(/^\/operations\/([a-z0-9_-]+)$/i);
  if (op) return { page: 'operation', id: op[1] };

  return { page: 'notfound' };
}
