import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeOverview } from '../src/lib/format.js';
import {
  APP_COLORS,
  SLOW_WINDOW_MS,
  activeQueueItems,
  barSegmentSeparators,
  buildServerEntries,
  effectiveSourceState,
  nextSlowExpiryMs,
  resolveAppColor,
  serverAppColorMap,
  serverGaugeData,
  stackItemColorMap,
} from '../src/lib/servers.js';
import { appsOnDisk } from '../src/lib/storage.js';

test('serverAppColorMap gives stable colors independent of size order', () => {
  const entrySmall = {
    kind: 'docker',
    name: 'media',
    apps: [
      { name: 'immich_server', project: 'immich' },
      { name: 'jellyfin', project: 'media' },
      { name: 'portainer-agent', project: null },
    ],
  };
  const entryReordered = {
    kind: 'docker',
    name: 'media',
    apps: [
      { name: 'portainer-agent', project: null },
      { name: 'jellyfin', project: 'media' },
      { name: 'immich_server', project: 'immich' },
    ],
  };
  const m1 = serverAppColorMap(entrySmall);
  const m2 = serverAppColorMap(entryReordered);
  assert.equal(m1.get('stack/media'), m2.get('stack/media'));
  assert.equal(m1.get('stack/immich'), m2.get('stack/immich'));
  assert.equal(m1.get('container/portainer-agent'), m2.get('container/portainer-agent'));
  assert.notEqual(m1.get('stack/media'), m1.get('stack/immich'));
  assert.notEqual(m1.get('stack/media'), m1.get('container/portainer-agent'));
});

test('stackItemColorMap keeps container colors stable regardless of input order', () => {
  const a = stackItemColorMap(
    [{ name: 'radarr' }, { name: 'jellyfin' }, { name: 'sonarr' }],
    [{ source: '/data/media/tv' }, { source: '/data/media/movies' }],
  );
  const b = stackItemColorMap(
    [{ name: 'sonarr' }, { name: 'radarr' }, { name: 'jellyfin' }],
    [{ source: '/data/media/movies' }, { source: '/data/media/tv' }],
  );
  for (const k of ['c:jellyfin', 'c:radarr', 'c:sonarr', 'sf:/data/media/movies', 'sf:/data/media/tv']) {
    assert.equal(a.get(k), b.get(k));
  }
});

test('resolveAppColor gives the same color across OCI, stacks, standalone containers, and stack members', () => {
  const dockerEntry = {
    kind: 'docker',
    name: 'media',
    apps: [
      { name: 'radarr', project: 'media' },
      { name: 'jellyfin', project: 'media' },
      { name: 'portainer_agent', project: null },
    ],
  };
  const ociEntry = {
    kind: 'oci',
    name: 'pve1',
    apps: [
      { vmid: 101, name: 'vaultwarden' },
      { vmid: 102, name: 'beszel' },
    ],
  };
  assert.equal(
    resolveAppColor(dockerEntry, { kind: 'docker', project: 'media', isStack: true }),
    serverAppColorMap(dockerEntry).get('stack/media'),
  );
  assert.equal(
    resolveAppColor(dockerEntry, { kind: 'docker', name: 'portainer_agent', project: null }),
    serverAppColorMap(dockerEntry).get('container/portainer_agent'),
  );
  assert.equal(
    resolveAppColor(dockerEntry, { kind: 'docker', name: 'radarr', project: 'media' }),
    stackItemColorMap(dockerEntry.apps.filter((c) => c.project === 'media')).get('c:radarr'),
  );
  // Lookup without explicit project matches live container's stack color (Activity/Updates consistency).
  assert.equal(
    resolveAppColor(dockerEntry, { kind: 'docker', name: 'radarr' }),
    resolveAppColor(dockerEntry, { kind: 'docker', name: 'radarr', project: 'media' }),
  );
  assert.equal(
    resolveAppColor(ociEntry, { kind: 'oci', vmid: 101 }),
    serverAppColorMap(ociEntry).get('oci/101'),
  );
  // Unknown/removed app returns neutral fallback rather than a conflicting hash.
  assert.equal(resolveAppColor(dockerEntry, { kind: 'docker', name: 'ghost' }), 'var(--other-bar)');
});

test('barSegmentSeparators marks colliding neighbors without changing app colors', () => {
  const colliding = new Map([['a', APP_COLORS[0]], ['b', APP_COLORS[0]], ['c', APP_COLORS[1]], ['d', APP_COLORS[1]]]);
  const seps = barSegmentSeparators(
    [
      { key: 'a', kind: 'app' },
      { key: 'b', kind: 'app' },
      { key: 'internal', kind: 'internal' },
      { key: 'c', kind: 'app' },
      { key: 'd', kind: 'app' },
    ],
    colliding,
  );
  assert.equal(seps.has('a'), false);
  assert.equal(seps.has('b'), true);
  assert.equal(seps.has('c'), false);
  assert.equal(seps.has('d'), true);
  // Original identifying colors in the map stay untouched.
  assert.equal(colliding.get('a'), colliding.get('b'));
});

test('activeQueueItems hides only updated and keeps rolled-back, untouched, refused, skipped, waiting, running, needs-attention', () => {
  const queue = [
    { id: '1', state: 'updated' },
    { id: '2', state: 'rolled-back' },
    { id: '3', state: 'untouched' },
    { id: '4', state: 'waiting' },
    { id: '5', state: 'running' },
    { id: '6', state: 'needs-attention' },
    { id: '7', state: 'refused', error: 'Disk full' },
    { id: '8', state: 'skipped' },
  ];
  assert.deepEqual(
    activeQueueItems(queue).map((q) => q.id),
    ['2', '3', '4', '5', '6', '7', '8'],
  );
  assert.deepEqual(activeQueueItems(null), []);
});

test('mergeOverview orders status by overview at and figures by asOf/machineAt in both arrival orders', () => {
  const makeOv = ({ at, pveAsOf, pveErr, pveLate, hostAsOf, hostErr, hostLate, dAsOf, dErr, dLate, mAt, cpu }) => ({
    at,
    servers: [{ id: 'pve1', name: 'pve1', version: '9.3.1', uptime: 100, host: { cpu: 0.2, cores: 4, memory: { used: 10, total: 100 }, storages: [] } }],
    apps: [{ server: 'pve1', vmid: 101, name: 'vault', status: 'running', listed: true, allowed: true, disks: [] }],
    docker: [{ host: 'media', name: 'jellyfin', project: 'media', status: 'running', health: 'healthy', cpu }],
    sources: {
      proxmox: {
        pve1: {
          proxmox: { asOf: pveAsOf, error: pveErr, late: pveLate },
          host: { asOf: hostAsOf, error: hostErr, late: hostLate },
        },
      },
      docker: {
        media: {
          asOf: dAsOf,
          error: dErr,
          late: dLate,
          machineAt: mAt,
          machine: { os: 'Debian', uptime: 50, cores: 4, cpu, memory: { used: 10, total: 100 }, storages: [] },
        },
      },
    },
    queue: [],
  });

  const olderSlow = makeOv({
    at: '2026-12-27T12:00:50Z',
    pveAsOf: '2026-12-27T12:00:00Z',
    pveErr: 'slow',
    pveLate: true,
    hostAsOf: '2026-12-27T12:00:00Z',
    hostErr: 'slow',
    hostLate: true,
    dAsOf: '2026-12-27T12:00:00Z',
    dErr: 'slow',
    dLate: true,
    mAt: '2026-12-27T11:59:30Z',
    cpu: 0.11,
  });
  const newerOffline = makeOv({
    at: '2026-12-27T12:01:01Z',
    pveAsOf: '2026-12-27T12:00:00Z',
    pveErr: 'down',
    pveLate: false,
    hostAsOf: '2026-12-27T12:00:00Z',
    hostErr: 'down',
    hostLate: false,
    dAsOf: '2026-12-27T12:00:00Z',
    dErr: 'down',
    dLate: false,
    mAt: '2026-12-27T11:59:45Z',
    cpu: 0.22,
  });

  // Order 1: newer Offline arrives FIRST, then older Slow HTTP response arrives late -> must stay Offline!
  const m1 = mergeOverview(newerOffline, olderSlow);
  assert.equal(m1.sources.docker.media.late, false);
  assert.equal(m1.sources.docker.media.error, 'down');
  assert.equal(m1.sources.proxmox.pve1.proxmox.late, false);
  assert.equal(m1.sources.proxmox.pve1.proxmox.error, 'down');
  assert.equal(m1.sources.proxmox.pve1.host.late, false);
  assert.equal(m1.sources.proxmox.pve1.host.error, 'down');
  assert.equal(m1.sources.docker.media.machineAt, '2026-12-27T11:59:45Z');
  assert.equal(m1.sources.docker.media.machine.cpu, 0.22);

  // Order 2: older Slow arrives FIRST, then newer Offline SSE arrives -> must advance to Offline!
  const m2 = mergeOverview(olderSlow, newerOffline);
  assert.equal(m2.sources.docker.media.late, false);
  assert.equal(m2.sources.docker.media.error, 'down');
  assert.equal(m2.sources.proxmox.pve1.proxmox.late, false);
  assert.equal(m2.sources.proxmox.pve1.proxmox.error, 'down');
  assert.equal(m2.sources.proxmox.pve1.host.late, false);
  assert.equal(m2.sources.proxmox.pve1.host.error, 'down');
  assert.equal(m2.sources.docker.media.machineAt, '2026-12-27T11:59:45Z');
  assert.equal(m2.sources.docker.media.machine.cpu, 0.22);
});

test('mergeOverview keeps newer status/queue even when both asOf regress, and merges app list identically in both orders', () => {
  // Exact repro A: older overview (12:00:50) has newer healthy asOf (12:00:10);
  // newer overview (12:01:01) has older asOf (12:00:00) with both errors and new queue.
  const olderGood = {
    at: '2026-12-27T12:00:50Z',
    servers: [{ id: 'pve1', name: 'pve1', version: '9.3.1', uptime: 100, host: { cpu: 0.3, cores: 4, memory: { used: 30, total: 100 }, storages: [] } }],
    apps: [{ server: 'pve1', vmid: 1, name: 'one', status: 'running', listed: true, allowed: true, disks: [] }],
    sources: {
      proxmox: {
        pve1: {
          proxmox: { asOf: '2026-12-27T12:00:10Z', error: null, late: false },
          host: { asOf: '2026-12-27T12:00:10Z', error: null, late: false },
        },
      },
    },
    queue: [{ id: 'old', state: 'running' }],
  };
  const newerDown = {
    at: '2026-12-27T12:01:01Z',
    servers: [{ id: 'pve1', name: 'pve1', version: '9.3.1', uptime: 90, host: { cpu: 0.1, cores: 4, memory: { used: 10, total: 100 }, storages: [] } }],
    apps: [{ server: 'pve1', vmid: 1, name: 'one', status: 'stopped', listed: true, allowed: true, disks: [] }],
    sources: {
      proxmox: {
        pve1: {
          proxmox: { asOf: '2026-12-27T12:00:00Z', error: 'pve down', late: false },
          host: { asOf: '2026-12-27T12:00:00Z', error: 'host down', late: false },
        },
      },
    },
    queue: [{ id: 'new', state: 'refused', error: 'down' }],
  };
  const a1 = mergeOverview(olderGood, newerDown);
  const a2 = mergeOverview(newerDown, olderGood);
  for (const res of [a1, a2]) {
    assert.equal(res.at, '2026-12-27T12:01:01Z');
    assert.equal(res.sources.proxmox.pve1.proxmox.error, 'pve down');
    assert.equal(res.sources.proxmox.pve1.proxmox.late, false);
    assert.equal(res.sources.proxmox.pve1.proxmox.asOf, '2026-12-27T12:00:10Z');
    assert.equal(res.sources.proxmox.pve1.host.error, 'host down');
    assert.equal(res.sources.proxmox.pve1.host.late, false);
    assert.equal(res.sources.proxmox.pve1.host.asOf, '2026-12-27T12:00:10Z');
    assert.equal(res.servers[0].host.cpu, 0.3);
    assert.deepEqual(res.queue, [{ id: 'new', state: 'refused', error: 'down' }]);
  }

  // Exact repro B: equal asOf with different app membership -> tie-break by newer overview `at`
  const olderSlow = {
    at: '2026-12-27T12:00:50Z',
    servers: [{ id: 'pve1', name: 'pve1', version: '9.3.1', uptime: 100, host: { cpu: 0.2, cores: 4, memory: { used: 20, total: 100 }, storages: [] } }],
    apps: [
      { server: 'pve1', vmid: 1, name: 'one', status: 'running', listed: true, allowed: true, disks: [] },
      { server: 'pve1', vmid: 2, name: 'two', status: 'running', listed: true, allowed: true, disks: [] },
    ],
    sources: {
      proxmox: {
        pve1: {
          proxmox: { asOf: '2026-12-27T12:00:00Z', error: 'slow', late: true },
          host: { asOf: '2026-12-27T12:00:00Z', error: null, late: false },
        },
      },
    },
    queue: [],
  };
  const newerOffline = {
    at: '2026-12-27T12:01:01Z',
    servers: [{ id: 'pve1', name: 'pve1', version: '9.3.1', uptime: 100, host: { cpu: 0.2, cores: 4, memory: { used: 20, total: 100 }, storages: [] } }],
    apps: [
      { server: 'pve1', vmid: 1, name: 'one', status: 'running', listed: true, allowed: true, disks: [] },
    ],
    sources: {
      proxmox: {
        pve1: {
          proxmox: { asOf: '2026-12-27T12:00:00Z', error: 'down', late: false },
          host: { asOf: '2026-12-27T12:00:00Z', error: null, late: false },
        },
      },
    },
    queue: [],
  };
  const b1 = mergeOverview(olderSlow, newerOffline);
  const b2 = mergeOverview(newerOffline, olderSlow);
  assert.deepEqual(b1.apps.map((a) => a.vmid), [1]);
  assert.deepEqual(b2.apps.map((a) => a.vmid), [1]);
  assert.equal(b1.sources.proxmox.pve1.proxmox.error, 'down');
  assert.equal(b2.sources.proxmox.pve1.proxmox.error, 'down');
});

test('effectiveSourceState and nextSlowExpiryMs expire Slow to Offline after 1 minute from asOf', () => {
  const src = { asOf: '2026-12-27T12:00:00Z', error: 'Timed out', late: true };
  const t30 = Date.parse('2026-12-27T12:00:30Z');
  const t60 = Date.parse('2026-12-27T12:01:00Z');
  assert.deepEqual(effectiveSourceState(src, t30), { error: 'Timed out', late: true, offline: false, expired: false });
  assert.deepEqual(effectiveSourceState(src, t60), { error: 'Timed out', late: false, offline: true, expired: true });
  assert.equal(SLOW_WINDOW_MS, 60_000);
  assert.equal(nextSlowExpiryMs({ sources: { docker: { media: src } } }, t30), 30_000);
  assert.equal(nextSlowExpiryMs({ sources: { docker: { media: src } } }, t60), null);
});

test('slow, offline, normal, and Proxmox host-only error states are handled distinctly with separate machineAt/storageAt', () => {
  const nowMs = Date.parse('2026-12-27T12:14:30Z');
  const baseOverview = (pveSrc, hostSrc, dockerSrc) => ({
    servers: [{ id: 'pve1', name: 'pve1', version: '9.3.1', uptime: 1000, host: { cpu: 0.25, cores: 8, memory: { used: 20, total: 100 }, storages: [{ name: 'hdd', used: 30, total: 100 }] } }],
    apps: [{ server: 'pve1', vmid: 101, name: 'vault', status: 'running', listed: true, allowed: true, image: 'x/y', tag: '1', disks: [], update: null }],
    docker: [{ host: 'media', name: 'jellyfin', project: 'media', status: 'running', health: 'healthy', update: null }],
    sources: {
      proxmox: { pve1: { proxmox: pveSrc, host: hostSrc } },
      docker: { media: dockerSrc },
    },
  });
  const storageData = {
    servers: [
      { id: 'docker/media', at: '2026-12-27T10:24:00Z', used: 60, total: 100, apps: 50, other: 10, free: 40 },
    ],
  };

  // 1. Normal
  const normal = buildServerEntries(baseOverview(
    { asOf: '2026-12-27T12:14:20Z', error: null, late: false },
    { asOf: '2026-12-27T12:14:20Z', error: null, late: false },
    { asOf: '2026-12-27T12:14:25Z', machineAt: '2026-12-27T12:14:00Z', error: null, late: false, machine: { os: 'Debian', uptime: 500, cores: 4, cpu: 0.1, memory: { used: 10, total: 100 }, storages: [{ name: '/', used: 20, total: 100 }] } },
  ), storageData, nowMs);
  assert.equal(normal[0].offline, false);
  assert.equal(normal[0].late, false);
  assert.equal(normal[1].machineAt, '2026-12-27T12:14:00Z');
  assert.equal(normal[1].diskSource, 'storage');
  assert.equal(normal[1].storageAt, '2026-12-27T10:24:00Z');
  assert.equal(serverGaugeData(normal[1]).cpu.valueText, '10%');

  // 2. Slow (within 60s) -> amber, keeps gauges, NOT a red problem
  const slow = buildServerEntries(baseOverview(
    { asOf: '2026-12-27T12:14:00Z', error: 'Timed out', late: true },
    { asOf: '2026-12-27T12:14:00Z', error: null, late: false },
    { asOf: '2026-12-27T12:14:00Z', machineAt: '2026-12-27T12:13:30Z', error: 'Timed out', late: true, machine: { os: 'Debian', uptime: 500, cores: 4, cpu: 0.3, memory: { used: 40, total: 100 }, storages: [{ name: '/', used: 50, total: 100 }] } },
  ), null, nowMs);
  assert.equal(slow[0].late, true);
  assert.equal(slow[0].offline, false);
  assert.equal(slow[1].late, true);
  assert.equal(slow[1].offline, false);
  assert.equal(slow[1].machineAt, '2026-12-27T12:13:30Z');
  assert.equal(slow[1].problems.filter((p) => p.severity === 'bad').length, 0);
  assert.equal(serverGaugeData(slow[1]).cpu.valueText, '30%');

  // 2b. Slow expired (>= 60s with no updates) -> Offline automatically!
  const slowExpired = buildServerEntries(baseOverview(
    { asOf: '2026-12-27T12:14:00Z', error: 'Timed out', late: true },
    { asOf: '2026-12-27T12:14:00Z', error: null, late: false },
    { asOf: '2026-12-27T12:14:00Z', machineAt: '2026-12-27T12:13:30Z', error: 'Timed out', late: true, machine: { os: 'Debian', uptime: 500, cores: 4, cpu: 0.3, memory: { used: 40, total: 100 }, storages: [{ name: '/', used: 50, total: 100 }] } },
  ), null, Date.parse('2026-12-27T12:15:01Z'));
  assert.equal(slowExpired[1].late, false);
  assert.equal(slowExpired[1].offline, true);
  assert.equal(serverGaugeData(slowExpired[1]).cpu.pct, null);

  // 3. Offline (error + late: false) -> empty gauges + red problem
  const offline = buildServerEntries(baseOverview(
    { asOf: '2026-12-27T12:00:00Z', error: 'Connection refused', late: false },
    { asOf: '2026-12-27T12:00:00Z', error: null, late: false },
    { asOf: '2026-12-27T12:00:00Z', error: 'Connection refused', late: false, machine: { os: 'Debian', uptime: 500, cores: 4, cpu: 0.3, memory: { used: 40, total: 100 }, storages: [{ name: '/', used: 50, total: 100 }] } },
  ), null, nowMs);
  assert.equal(offline[0].offline, true);
  assert.equal(offline[1].offline, true);
  assert.equal(serverGaugeData(offline[1]).cpu.pct, null);

  // 4. Proxmox host-only error while proxmox is healthy -> NOT Offline, gauges remain current
  const hostOnly = buildServerEntries(baseOverview(
    { asOf: '2026-12-27T12:14:25Z', error: null, late: false },
    { asOf: '2026-12-27T12:10:00Z', error: 'SSH helper down', late: false },
    { asOf: '2026-12-27T12:14:25Z', error: null, late: false, machine: null },
  ), null, nowMs);
  assert.equal(hostOnly[0].offline, false);
  assert.equal(hostOnly[0].hostError, 'SSH helper down');
  assert.equal(hostOnly[0].problems.filter((p) => p.severity === 'bad').length, 0);
  assert.equal(serverGaugeData(hostOnly[0]).cpu.valueText, '25%');
});

test('appsOnDisk omits zero-byte Shared across stacks chips', () => {
  const res = appsOnDisk(
    {
      id: 'docker/s',
      kind: 'docker',
      name: 's',
      parts: [
        { kind: 'data', source: '/x', disk: '/dev/sda1', bytes: 0, users: ['a', 'b'] },
        { kind: 'data', source: '/y', disk: '/dev/sda1', bytes: 50, users: ['a'] },
      ],
    },
    '/dev/sda1',
    { dockerContainers: [{ name: 'a', project: 'p1' }, { name: 'b', project: 'p2' }] },
  );
  assert.deepEqual(res.apps.map((a) => a.key), ['stack/p1']);
});
