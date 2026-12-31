import test from 'node:test';
import assert from 'node:assert/strict';
import { matchRoute, resolveLegacyRoute } from '../src/lib/router.js';
import { APP_COLORS, assignPalette, buildServerEntries, ociAppKey, ociAppPath, ociReviewPath, serverGaugeData, serverIssueCount, slotForServer } from '../src/lib/servers.js';
import { PCT_BAD, PCT_WARN, fmtCpu, fmtUptime, pctOf, pctTone } from '../src/lib/format.js';

test('server-first routes keyed by server ID and legacy redirects', () => {
  assert.deepEqual(matchRoute('/'), { page: 'home' });
  assert.deepEqual(matchRoute('/containers'), { page: 'home', redirect: '/' });
  assert.deepEqual(matchRoute('/updates'), { page: 'updates' });
  assert.deepEqual(matchRoute('/operations'), { page: 'operations' });
  assert.deepEqual(matchRoute('/resources'), { page: 'resources' });
  assert.deepEqual(matchRoute('/settings'), { page: 'settings' });
  assert.deepEqual(matchRoute('/servers/proxmox/pve1'), { page: 'server', id: 'proxmox/pve1', server: 'pve1' });
  assert.deepEqual(matchRoute('/servers/proxmox/pve1/storage'), { page: 'storage', id: 'proxmox/pve1', server: 'pve1' });
  assert.deepEqual(matchRoute('/servers/proxmox/pve1/apps'), { page: 'apps', id: 'proxmox/pve1', server: 'pve1' });
  assert.deepEqual(matchRoute('/servers/proxmox/pve1/activity'), { page: 'activity', id: 'proxmox/pve1', server: 'pve1' });
  assert.deepEqual(matchRoute('/servers/proxmox/pve1/apps/202'), { page: 'detail', server: 'pve1', vmid: 202 });
  assert.deepEqual(matchRoute('/servers/proxmox/pve1/apps/202/review'), { page: 'review', server: 'pve1', vmid: 202 });
  assert.deepEqual(matchRoute('/servers/proxmox'), { page: 'server', legacy: true, sub: null });
  assert.deepEqual(matchRoute('/servers/proxmox/storage'), { page: 'storage', legacy: true, sub: 'storage' });
  assert.deepEqual(matchRoute('/servers/proxmox/apps'), { page: 'apps', legacy: true, sub: 'apps' });
  assert.deepEqual(matchRoute('/servers/proxmox/activity'), { page: 'activity', legacy: true, sub: 'activity' });
  assert.deepEqual(matchRoute('/apps/202'), { page: 'detail', vmid: 202, legacy: true });
  assert.deepEqual(matchRoute('/apps/202/review'), { page: 'review', vmid: 202, legacy: true });
  assert.deepEqual(matchRoute('/servers/docker/alpha'), { page: 'server', id: 'docker/alpha', host: 'alpha' });
  assert.deepEqual(matchRoute('/servers/docker/alpha/storage'), { page: 'storage', id: 'docker/alpha', host: 'alpha' });
  assert.deepEqual(matchRoute('/servers/docker/alpha/apps'), { page: 'apps', id: 'docker/alpha', host: 'alpha' });
  assert.deepEqual(matchRoute('/servers/docker/alpha/activity'), { page: 'activity', id: 'docker/alpha', host: 'alpha' });
  assert.deepEqual(matchRoute('/servers/docker/alpha/stacks/my-stack'), { page: 'stack', id: 'docker/alpha', host: 'alpha', project: 'my-stack' });
  assert.deepEqual(matchRoute('/servers/docker/alpha/stacks/encoded%20stack'), { page: 'stack', id: 'docker/alpha', host: 'alpha', project: 'encoded stack' });
  assert.equal(matchRoute('/servers/docker/alpha/stacks/%2e%2e').page, 'notfound');
  assert.equal(matchRoute('/servers/alpha').page, 'notfound');
});

test('resolveLegacyRoute redirects only with exactly 1 Proxmox server, else to /', () => {
  const legacyRoutes = [
    matchRoute('/servers/proxmox'),
    matchRoute('/servers/proxmox/storage'),
    matchRoute('/servers/proxmox/apps'),
    matchRoute('/servers/proxmox/activity'),
    matchRoute('/apps/202'),
    matchRoute('/apps/202/review'),
  ];
  for (const r of legacyRoutes) {
    assert.equal(resolveLegacyRoute(r, []), '/');
    assert.equal(resolveLegacyRoute(r, [{ id: 'pve1' }, { id: 'pve2' }]), '/');
  }
  assert.deepEqual(
    legacyRoutes.map((r) => resolveLegacyRoute(r, [{ id: 'pve1' }])),
    [
      '/servers/proxmox/pve1',
      '/servers/proxmox/pve1/storage',
      '/servers/proxmox/pve1/apps',
      '/servers/proxmox/pve1/activity',
      '/servers/proxmox/pve1/apps/202',
      '/servers/proxmox/pve1/apps/202/review',
    ],
  );
  assert.equal(resolveLegacyRoute(matchRoute('/servers/proxmox/pve1'), [{ id: 'pve1' }]), null);
});

test('Proxmox and Docker hosts with the same name never collide in identity or routes', () => {
  const overview = {
    servers: [{ id: 'pve1', name: 'pve1', version: '9.3.1', uptime: 100, host: { cpu: 0.1, cores: 8, memory: { used: 2, total: 8 }, storages: [] } }],
    apps: [{ server: 'pve1', vmid: 101, name: 'vault', status: 'running', listed: true, allowed: true, image: 'x/y', tag: '1', disks: [], update: null }],
    docker: [{ host: 'pve1', name: 'web', project: 'site', status: 'running', health: 'unhealthy', update: null }],
    sources: {
      proxmox: {
        pve1: {
          proxmox: { asOf: '2026-12-27T00:00:00Z', error: null },
          host: { asOf: '2026-12-27T00:00:00Z', error: null },
        },
      },
      docker: {
        pve1: { asOf: '2026-12-27T00:00:00Z', error: null, machine: { os: 'Debian', uptime: 100, cpu: 0.1, cores: 2, memory: { used: 1, total: 4 }, storages: [] } },
      },
    },
  };
  const entries = buildServerEntries(overview);
  assert.deepEqual(entries.map((e) => [e.id, e.path, e.name, e.kind]), [
    ['proxmox/pve1', '/servers/proxmox/pve1', 'pve1', 'oci'],
    ['docker/pve1', '/servers/docker/pve1', 'pve1', 'docker'],
  ]);
  assert.equal(serverIssueCount(overview, 'pve1', 'oci'), 0);
  assert.equal(serverIssueCount(overview, 'pve1', 'docker'), 1);
});

test('two Proxmox servers with the same vmid never collide in entries or helpers', () => {
  assert.notEqual(ociAppKey('pve1', 202), ociAppKey('pve2', 202));
  assert.equal(ociAppPath('pve1', 202), '/servers/proxmox/pve1/apps/202');
  assert.equal(ociReviewPath('pve2', 202), '/servers/proxmox/pve2/apps/202/review');
  const overview = {
    servers: [
      { id: 'pve1', name: 'pve1', version: '9.3.1', uptime: 100, host: { cpu: 0.1, cores: 8, memory: { used: 2, total: 8 }, storages: [] } },
      { id: 'pve2', name: 'pve2', version: '9.3.1', uptime: 200, host: { cpu: 0.2, cores: 6, memory: { used: 3, total: 8 }, storages: [] } },
    ],
    apps: [
      { server: 'pve1', vmid: 202, name: 'vaultwarden', status: 'running', listed: true, allowed: true, image: 'x/a', tag: '1', disks: [], update: null },
      { server: 'pve2', vmid: 202, name: 'paperless', status: 'stopped', listed: true, allowed: true, image: 'x/b', tag: '2', disks: [{ path: '/data', used: 95, total: 100 }], update: null, operation: { id: 'op1', kind: 'update', outcome: 'needs-attention' } },
    ],
    docker: [],
    sources: {
      proxmox: {
        pve1: { proxmox: { asOf: '2026-12-27T00:00:00Z', error: null }, host: { asOf: '2026-12-27T00:00:00Z', error: null } },
        pve2: { proxmox: { asOf: '2026-12-27T00:00:00Z', error: null }, host: { asOf: '2026-12-27T00:00:00Z', error: null } },
      },
      docker: {},
    },
  };
  const entries = buildServerEntries(overview);
  assert.deepEqual(entries.map((e) => [e.id, e.serverId, e.apps.map((a) => a.name)]), [
    ['proxmox/pve1', 'pve1', ['vaultwarden']],
    ['proxmox/pve2', 'pve2', ['paperless']],
  ]);
  assert.equal(serverIssueCount(overview, 'pve1', 'oci'), 0);
  assert.equal(serverIssueCount(overview, 'pve2', 'oci'), 2);
  assert.equal(entries[1].problems[0].to, '/operations/op1');
  assert.equal(entries[1].problems[1].to, '/servers/proxmox/pve2/apps/202');
});

test('server slots and entries work for Proxmox-only, Docker-only, and partial failure', () => {
  assert.equal(slotForServer('oci', 0), 0);
  assert.notEqual(slotForServer('oci', 1), slotForServer('oci', 0));
  assert.equal(slotForServer('docker', 0), 1);
  assert.equal(slotForServer('docker', 1), 2);
  assert.notEqual(slotForServer('docker', 0), slotForServer('docker', 1));

  // Docker-only (no Proxmox)
  const dockerOnly = buildServerEntries({
    servers: [],
    apps: [],
    docker: [{ host: 'node-a', name: 'web', project: 'app', status: 'running', health: 'unhealthy', update: null }],
    sources: {
      proxmox: {},
      docker: {
        'node-a': { asOf: '2026-12-27T00:00:00Z', error: null, machine: { os: 'Debian', uptime: 100, cpu: 0.1, cores: 2, memory: { used: 1, total: 4 }, storages: [] } },
        'node-b': { asOf: null, error: 'Connection refused', machine: null },
      },
    },
  });
  assert.deepEqual(dockerOnly.map((e) => [e.id, e.kind, e.slot]), [
    ['docker/node-a', 'docker', 1],
    ['docker/node-b', 'docker', 2],
  ]);
  assert.equal(dockerOnly[0].problems.length, 1);
  assert.equal(dockerOnly[1].error, 'Connection refused');

  // Proxmox-only (no Docker)
  const pveOnly = buildServerEntries({
    servers: [{ id: 'pve1', name: 'pve1', version: '9.0', uptime: 500, host: { cpu: 0.2, cores: 4, memory: { used: 2, total: 8 }, storages: [] } }],
    apps: [{ server: 'pve1', vmid: 100, name: 'app1', status: 'running', listed: true, allowed: true, image: 'x/y', tag: '1', disks: [], update: null }],
    docker: [],
    sources: {
      proxmox: { pve1: { proxmox: { asOf: '2026-12-27T00:00:00Z', error: null }, host: { asOf: '2026-12-27T00:00:00Z', error: null } } },
      docker: {},
    },
  });
  assert.equal(pveOnly.length, 1);
  assert.equal(pveOnly[0].id, 'proxmox/pve1');
  assert.equal(pveOnly[0].kind, 'oci');
  assert.equal(pveOnly[0].slot, 0);
});

test('assignPalette gives unique colors to up to 12 items on the same page', () => {
  assert.equal(APP_COLORS.length, 12);
  const bossKeys = ['oci/9910', 'oci/202', 'oci/131', 'oci/905', 'oci/304', 'oci/9902'];
  const bossMap = assignPalette(bossKeys);
  assert.equal(new Set(bossKeys.map((k) => bossMap.get(k))).size, bossKeys.length);

  const mediaKeys = [
    'sf:/data/media/movies', 'sf:/data/media/tv', 'sf:/data/downloads',
    'c:jellyfin', 'c:radarr', 'c:sonarr', 'c:qbittorrent', 'c:prowlarr', 'c:jellyseerr', 'c:flaresolverr', 'c:media-tailscale-proxy',
  ];
  const mediaMap = assignPalette(mediaKeys);
  assert.equal(new Set(mediaKeys.map((k) => mediaMap.get(k))).size, mediaKeys.length);
  assert.equal(assignPalette([...mediaKeys, 'c:jellyfin']).get('c:jellyfin'), mediaMap.get('c:jellyfin'));
});

test('fmtUptime shows whole days from 1 day up', () => {
  assert.equal(fmtUptime(42 * 86400), '42 days');
  assert.equal(fmtUptime(86400 + 3600), '1 day');
  assert.equal(fmtUptime(2 * 3600 + 180), '2h 3m');
  assert.equal(fmtUptime(45 * 60), '45m');
});

test('gauge thresholds use single constants (74, 75, 89, 90) and handle missing data', () => {
  assert.equal(PCT_WARN, 75);
  assert.equal(PCT_BAD, 90);
  assert.equal(pctTone(74), 'ok');
  assert.equal(pctTone(75), 'warn');
  assert.equal(pctTone(89), 'warn');
  assert.equal(pctTone(90), 'bad');
  assert.equal(pctTone(100), 'bad');
  assert.equal(pctTone(null), '');
  assert.equal(pctTone(undefined), '');
  assert.equal(pctTone(Number.NaN), '');
  assert.equal(pctOf(null, 100), null);
  assert.equal(pctOf(50, 0), null);
  assert.equal(fmtCpu(null), '—');
});

test('serverGaugeData clears all gauges when offline even with stale cached data', () => {
  const g = serverGaugeData({
    error: 'Connection timed out',
    cpu: 0.42,
    cores: 8,
    memory: { used: 40, total: 100 },
    storage: { used: 50, total: 100 },
    storages: [{ used: 50, total: 100 }],
  });
  assert.deepEqual(
    [g.cpu.pct, g.ram.pct, g.disk.pct, g.cpu.valueText, g.ram.valueText, g.disk.valueText],
    [null, null, null, '—', '—', '—'],
  );
  assert.deepEqual([g.cpu.detail, g.ram.detail, g.disk.detail], [null, null, null]);
});

test('serverGaugeData requires complete valid disk pairs from a single source and matches displayed tone', () => {
  // Missing used in backup list must never become 0%
  const missingUsed = serverGaugeData({
    error: null,
    cpu: 0.1,
    cores: 4,
    memory: { used: 20, total: 100 },
    storage: null,
    storages: [{ used: null, total: 100 }],
  });
  assert.equal(missingUsed.disk.pct, null);
  assert.equal(missingUsed.disk.valueText, '—');

  // Partial rows across backup list must not mix mismatched sums
  const partialRows = serverGaugeData({
    error: null,
    cpu: 0.1,
    cores: 4,
    memory: { used: 20, total: 100 },
    storage: null,
    storages: [{ used: 20, total: null }, { used: null, total: 100 }],
  });
  assert.equal(partialRows.disk.pct, null);

  // Incomplete storage object must never mix storage.used with storages.total
  const incompleteStorage = serverGaugeData({
    error: null,
    cpu: 0.1,
    cores: 4,
    memory: { used: 20, total: 100 },
    storage: { used: 50, total: null },
    storages: [{ used: 10, total: 100 }],
  });
  assert.equal(incompleteStorage.disk.pct, 10);
  assert.equal(incompleteStorage.disk.detail.used, 10);
  assert.equal(incompleteStorage.disk.detail.total, 100);

  // Measured 0% renders as 0% with ok tone
  const zeroDisk = serverGaugeData({
    error: null,
    cpu: 0,
    cores: 2,
    memory: { used: 0, total: 100 },
    storage: { used: 0, total: 100 },
    storages: [],
  });
  assert.deepEqual([zeroDisk.disk.pct, zeroDisk.disk.valueText, zeroDisk.disk.tone], [0, '0%', 'ok']);

  // Displayed rounded percentage drives tone: 74.6 -> "75%" (warn), 89.6 -> "90%" (bad)
  const boundary = serverGaugeData({
    error: null,
    cpu: 0.744,
    cores: 4,
    memory: { used: 74.6, total: 100 },
    storage: { used: 89.6, total: 100 },
    storages: [],
  });
  assert.deepEqual([boundary.cpu.valueText, boundary.cpu.tone], ['74%', 'ok']);
  assert.deepEqual([boundary.ram.valueText, boundary.ram.tone], ['75%', 'warn']);
  assert.deepEqual([boundary.disk.valueText, boundary.disk.tone], ['90%', 'bad']);
});
