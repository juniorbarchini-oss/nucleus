// Development-only fake API matching docs/api.md exactly.
// Excluded from web/dist. Supports scenarios via FAKE_SCENARIO env var.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(HERE, '../dist');
const PORT = Number(process.env.FAKE_API_PORT || 8091);
const SCENARIO = process.env.FAKE_SCENARIO || 'normal';
const SERVE_DIST = process.argv.includes('--serve-dist');
const AUTOLOGIN = process.env.FAKE_AUTOLOGIN || '';

const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
};

const MiB = 1024 * 1024;
const GiB = 1024 * 1024 * 1024;
const TiB = 1024 * GiB;
const nowIso = () => new Date().toISOString();

const STEPS = {
  update: ['check', 'image', 'stage', 'stop', 'backup', 'snapshot', 'sync', 'configure', 'start', 'health', 'commit', 'cleanup'],
  rollback: ['check', 'stage', 'stop', 'backup', 'snapshot', 'sync', 'configure', 'start', 'health', 'commit', 'cleanup'],
  variables: ['check', 'stop', 'backup', 'snapshot', 'configure', 'start', 'health', 'commit', 'cleanup'],
  create: ['check', 'image', 'create', 'variables', 'start', 'health', 'publish', 'cleanup'],
  delete: ['check', 'backup', 'destroy', 'cleanup'],
};

function makeSpark(base, amp) {
  const out = [];
  for (let i = 0; i < 48; i++) {
    if (i === 19 && base < 0.005) {
      out.push(null); // show a realistic gap handling
      continue;
    }
    const wave = Math.sin(i * 0.41) * amp * 0.55 + Math.cos(i * 0.93) * amp * 0.25;
    out.push(Math.max(0.001, +(base + wave).toFixed(4)));
  }
  out[47] = base;
  return out;
}

function makeHistory(range, app) {
  const counts = { hour: 30, day: 48, week: 42, month: 30 };
  const stepMs = { hour: 120e3, day: 1800e3, week: 14400e3, month: 86400e3 };
  const n = counts[range] || 48;
  const dt = stepMs[range] || 1800e3;
  const now = Date.now();
  const baseMem = app.memory.used ?? 16 * MiB;
  const baseCpu = app.cpu ?? 0.004;
  const baseIn = app.net.in ?? 4000;
  const baseOut = app.net.out ?? 2500;
  const rootDisk = app.disks?.[0]?.used ?? 80 * MiB;
  const points = [];
  for (let i = 0; i < n; i++) {
    const t = new Date(now - (n - 1 - i) * dt).toISOString();
    if (i === Math.floor(n * 0.42) && range === 'day') {
      points.push({ t, cpu: null, memory: null, netIn: null, netOut: null, disk: null });
      continue;
    }
    const wave = Math.sin(i * 0.5 + app.vmid);
    const wave2 = Math.cos(i * 0.35 + app.vmid);
    points.push({
      t,
      cpu: Math.max(0.0005, +(baseCpu * (1 + 0.45 * wave + 0.2 * wave2)).toFixed(4)),
      memory: Math.round(Math.min(app.memory.total, Math.max(MiB, baseMem * (1 + 0.09 * wave + 0.04 * wave2)))),
      netIn: Math.round(Math.max(100, baseIn * (1 + 0.4 * wave2))),
      netOut: Math.round(Math.max(100, baseOut * (1 + 0.35 * wave))),
      disk: Math.round(rootDisk * (0.96 + 0.04 * (i / Math.max(1, n - 1)))),
    });
  }
  return { range, points };
}

function initialApps() {
  if (SCENARIO === 'empty') return [];
  return [
    {
      kind: 'oci',
      server: 'pve1',
      vmid: 202,
      uid: 'uid-202-vaultwarden',
      name: 'vaultwarden',
      backup_storage: 'pbs',
      status: 'running',
      listed: true,
      allowed: false,
      ip: '192.0.2.202',
      url: 'https://192.0.2.202/',
      mac: 'BC:24:11:A4:02:02',
      bridge: 'vmbr0',
      gateway: '192.0.2.1',
      health: { type: 'http', url: 'http://192.0.2.202:80/alive', expect: 200 },
      ephemeral: [],
      image: 'docker.io/vaultwarden/server',
      tag: '1.32.7',
      digest: 'sha256:9f2c8d14ab77e01c4b2d89aa03f1c7d4109e2a4b6c8d0e1f2a3b4c5d6e7f8014',
      memory: { used: Math.round(16.8 * MiB), total: 64 * MiB },
      cpu: 0.004,
      cores: 1,
      net: { in: 2150, out: 3480 },
      uptime: 1570920,
      spark: makeSpark(0.004, 0.003),
      disks: [
        { key: 'rootfs', path: '/', volume: 'local-lvm:vm-202-disk-0', used: 306 * MiB, total: 973 * MiB, backup: true },
        { key: 'mp0', path: '/data', volume: 'local-lvm:vm-202-disk-1', used: Math.round(0.9 * MiB), total: 973 * MiB, backup: true },
      ],
      update: null,
      checkedAt: nowIso(),
      checkError: null,
      lastBackup: '2026-12-23T06:12:00Z',
      operation: null,
    },
    {
      kind: 'oci',
      server: 'pve1',
      vmid: 304,
      uid: 'uid-304-router-acs',
      name: 'router-acs',
      backup_storage: 'pbs',
      status: 'running',
      listed: true,
      allowed: false,
      ip: '192.0.2.204',
      url: 'http://192.0.2.204:7547/',
      mac: 'BC:24:11:A4:02:04',
      bridge: 'vmbr0',
      gateway: '192.0.2.1',
      health: { type: 'http', url: 'http://192.0.2.204:7547/health', expect: 200 },
      ephemeral: [],
      image: 'ghcr.io/example/router-acs',
      tag: '0.9.4',
      digest: 'sha256:2b7e5c4d90a1f8326e4b1c0d9a8f7e6d5c4b3a2918071625344352617089ab12',
      memory: { used: Math.round(18.4 * MiB), total: 128 * MiB },
      cpu: 0.011,
      cores: 1,
      net: { in: 6960, out: 4300 },
      uptime: 848400,
      spark: makeSpark(0.011, 0.008),
      disks: [
        { key: 'rootfs', path: '/', volume: 'local-lvm:vm-304-disk-0', used: 57 * MiB, total: 973 * MiB, backup: true },
        { key: 'mp0', path: '/data', volume: 'hdd2:304/vm-304-disk-0.raw', used: Math.round(4.6 * MiB), total: 973 * MiB, backup: false },
      ],
      update: { tag: '0.10.0', digest: 'sha256:7f91c2a4d8e3b0569a1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f34' },
      checkedAt: nowIso(),
      checkError: 'Private registry requires staged archive verification.',
      lastBackup: null,
      operation: SCENARIO === 'needs-attention'
        ? { id: 'w3c7y5h9u2', kind: 'update', step: 'rollback', outcome: 'needs-attention' }
        : null,
    },
    {
      kind: 'oci',
      server: 'pve1',
      vmid: 905,
      uid: 'uid-905-pihole2',
      name: 'pihole2',
      backup_storage: 'pbs',
      status: 'running',
      listed: true,
      allowed: false,
      ip: '192.0.2.7',
      url: 'http://192.0.2.7/admin/',
      mac: 'BC:24:11:A4:00:07',
      bridge: 'vmbr0',
      gateway: '192.0.2.1',
      health: { type: 'http', url: 'http://192.0.2.7:80/admin/login', expect: 200 },
      ephemeral: [],
      image: 'docker.io/pihole/pihole',
      tag: '2026.02.0',
      digest: 'sha256:6d3a1b9e84f2c7103a5e8d9f0123456789abcdef0123456789abcdef01238c90',
      memory: { used: Math.round(11.6 * MiB), total: 256 * MiB },
      cpu: 0.007,
      cores: 1,
      net: { in: 18840, out: 15250 },
      uptime: 2372700,
      spark: makeSpark(0.007, 0.004),
      disks: [
        { key: 'rootfs', path: '/', volume: 'local-lvm:vm-905-disk-0', used: 105 * MiB, total: 185 * MiB, backup: true },
        { key: 'mp0', path: '/etc/pihole', volume: 'local-lvm:vm-905-disk-1', used: Math.round(24.7 * MiB), total: Math.round(43.7 * MiB), backup: true },
      ],
      update: null,
      checkedAt: nowIso(),
      checkError: null,
      lastBackup: '2026-12-23T06:18:00Z',
      operation: null,
    },
    {
      kind: 'oci',
      server: 'pve1',
      vmid: 9901,
      uid: 'uid-9901-beszel',
      name: 'oci-lab-beszel',
      backup_storage: 'pbs',
      status: 'running',
      listed: true,
      allowed: true,
      ip: '192.0.2.240',
      url: 'http://192.0.2.240:8090/',
      mac: 'BC:24:11:A4:02:40',
      bridge: 'vmbr0',
      gateway: '192.0.2.1',
      health: { type: 'http', url: 'http://192.0.2.240:8090/api/health', expect: 200 },
      ephemeral: [],
      image: 'docker.io/henrygd/beszel',
      tag: '0.21.1',
      digest: 'sha256:5c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d',
      memory: { used: Math.round(8.9 * MiB), total: 256 * MiB },
      cpu: 0.003,
      cores: 1,
      net: { in: 4900, out: 2000 },
      uptime: 353460,
      spark: makeSpark(0.003, 0.002),
      disks: [
        { key: 'rootfs', path: '/', volume: 'local-lvm:vm-9901-disk-0', used: Math.round(32.7 * MiB), total: 973 * MiB, backup: true },
        { key: 'mp0', path: '/beszel_data', volume: 'local-lvm:vm-9901-disk-1', used: Math.round(0.8 * MiB), total: 973 * MiB, backup: true },
        { key: 'mp1', path: '/extra', volume: 'local-lvm:vm-9901-disk-2', used: Math.round(0.3 * MiB), total: 973 * MiB, backup: true },
      ],
      update: { tag: '0.21.2', digest: 'sha256:8e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f' },
      checkedAt: nowIso(),
      checkError: null,
      lastBackup: '2026-12-23T21:47:47Z',
      operation: null,
    },
    {
      kind: 'oci',
      server: 'pve1',
      vmid: 9904,
      uid: 'uid-9904-custom',
      name: 'oci-custom-demo',
      backup_storage: 'pbs',
      status: 'running',
      listed: true,
      allowed: true,
      ip: '192.0.2.244',
      url: 'http://192.0.2.244:3000/',
      mac: 'BC:24:11:A4:02:44',
      bridge: 'vmbr0',
      gateway: '192.0.2.1',
      health: { type: 'running' },
      ephemeral: [],
      image: null,
      tag: null,
      digest: null,
      memory: { used: Math.round(12.2 * MiB), total: 128 * MiB },
      cpu: 0.005,
      cores: 1,
      net: { in: 1450, out: 980 },
      uptime: 184200,
      spark: makeSpark(0.005, 0.003),
      disks: [
        { key: 'rootfs', path: '/', volume: 'local-lvm:vm-9904-disk-0', used: 48 * MiB, total: 973 * MiB, backup: true },
        { key: 'mp0', path: '/data', volume: 'local-lvm:vm-9904-disk-1', used: Math.round(2.4 * MiB), total: 973 * MiB, backup: true },
      ],
      update: null,
      checkedAt: null,
      checkError: null,
      lastBackup: '2026-12-23T06:20:00Z',
      operation: null,
    },
    {
      kind: 'oci',
      server: 'pve1',
      vmid: 9905,
      uid: 'uid-9905-stopped',
      name: 'oci-stopped-demo',
      backup_storage: 'pbs',
      status: 'stopped',
      listed: true,
      allowed: true,
      ip: '192.0.2.245',
      url: null,
      mac: 'BC:24:11:A4:02:45',
      bridge: 'vmbr0',
      gateway: '192.0.2.1',
      health: { type: 'running' },
      ephemeral: [],
      image: 'docker.io/library/alpine',
      tag: '3.21',
      digest: 'sha256:0a1b2c3d4e5f67890123456789abcdef0123456789abcdef0123456789abcdef',
      memory: { used: 0, total: 128 * MiB },
      cpu: 0,
      cores: 1,
      net: { in: 0, out: 0 },
      uptime: 0,
      spark: makeSpark(0.001, 0),
      disks: [
        { key: 'rootfs', path: '/', volume: 'local-lvm:vm-9905-disk-0', used: 22 * MiB, total: 973 * MiB, backup: true },
        { key: 'mp0', path: '/data', volume: 'local-lvm:vm-9905-disk-1', used: Math.round(6.1 * MiB), total: 2 * GiB, backup: true },
      ],
      update: null,
      checkedAt: nowIso(),
      checkError: null,
      lastBackup: '2026-12-22T18:00:00Z',
      operation: null,
    },
    {
      kind: 'oci',
      server: 'pve1',
      vmid: 9912,
      uid: null,
      name: 'oci-unmanaged-demo',
      backup_storage: null,
      status: 'running',
      listed: false,
      allowed: true,
      ip: '192.0.2.248',
      url: null,
      mac: 'BC:24:11:A4:02:48',
      bridge: 'vmbr0',
      gateway: '192.0.2.1',
      health: null,
      ephemeral: [],
      image: null,
      tag: null,
      digest: null,
      memory: { used: 14 * MiB, total: 128 * MiB },
      cpu: 0.002,
      cores: 1,
      net: { in: 820, out: 410 },
      uptime: 43200,
      spark: makeSpark(0.002, 0.001),
      disks: null,
      update: null,
      checkedAt: null,
      checkError: null,
      lastBackup: null,
      operation: null,
    },
  ];
}

const apps = initialApps();

// Cases of the import page. `extra` replaces fields of the answer.
const SLOW_MS = Number(process.env.FAKE_SLOW_MS || 12000);
const manyTags = Array.from({ length: 320 }, (_, i) => `2.${Math.floor((319 - i) / 10)}.${(319 - i) % 10}`);
const importCases = [
  { vmid: 131, name: 'tandem', ip: '192.0.2.131', running: false, images: ['ghcr.io/serversathome/tandem'], tags: ['1.38.0', '1.37.5', '1.37.4', 'latest'], proven: '1.37.5' },
  { vmid: 132, name: 'uptime-kuma', ip: '192.0.2.132', running: true, port: 3001, images: ['docker.io/louislam/uptime-kuma', 'docker.io/elestio/uptime-kuma'], tags: [...manyTags, 'latest'], mismatch: '2.31.9' },
  { vmid: 133, name: 'custom-tool', ip: '192.0.2.133', running: true, images: [], tags: [] },
  { vmid: 134, name: 'registry-down', ip: '192.0.2.134', running: true, port: 80, images: ['docker.io/library/nginx'], tags: ['1.29.1', '1.29.0'], failures: 1 },
  { vmid: 135, name: 'changed-command', ip: '192.0.2.135', running: true, port: 8080, images: ['docker.io/library/caddy'], tags: ['2.10.2', '2.10.0'], proven: '2.10.0', mismatch: '2.10.0' },
  { vmid: 136, name: 'slow-answer', ip: null, running: false, delay: SLOW_MS, images: ['docker.io/vaultwarden/server'], tags: ['1.32.8', '1.32.7'], proven: '1.32.7' },
  { vmid: 138, name: 'found-by-files', ip: '192.0.2.138', running: false, images: ['ghcr.io/serversathome/tandem'], tags: ['0.49.1', '0.49.0', '0.46.2', '0.46.1', 'latest'], search: '0.46.2' },
  { vmid: 139, name: 'closest', ip: '192.0.2.139', running: true, port: 80, images: ['docker.io/pihole/pihole'], tags: ['2026.12.0', '2026.11.0', 'latest'], search: '2026.12.0', closest: true },
  { vmid: 140, name: 'search-fails', ip: '192.0.2.140', running: true, port: 80, images: ['docker.io/library/caddy'], tags: ['2.10.2', '2.10.0'], search: 'fail' },
  { vmid: 137, name: 'no-storage', ip: '192.0.2.137', running: true, port: 6379, images: ['docker.io/library/redis'], tags: ['8.2.1', '8.2.0'], proven: '8.2.0', extra: { backup_storage: null, stage_storage: null } },
];

function identify(found, image, tag) {
  const name = image || found.images[0] || null;
  const mine = Boolean(name) && found.images.includes(name);
  const tags = mine ? found.tags : name ? ['3.1.0', '3.0.2', '3.0.1', 'latest'] : [];
  const failed = found.failures > 0;
  if (failed) found.failures -= 1;
  const known = tag || (mine && !failed ? found.proven : null) || null;
  const digest = known && !failed && tags.includes(known) ? `sha256:${crypto.createHash('sha256').update(`${name}:${known}`).digest('hex')}` : null;
  return {
    vmid: found.vmid,
    name: found.name,
    running: found.running,
    images: image ? [] : found.images,
    image: name,
    tags: failed ? [] : tags,
    tag: known,
    suggested: Boolean(known) && !tag,
    digest,
    differences: digest && known === found.mismatch ? ['The start command is another one.', 'Variables of the image that the container does not have: CADDY_VERSION, XDG_DATA_HOME.'] : [],
    problem: failed ? 'The registry did not answer in time.' : known && !digest ? `The registry does not have version ${known}.` : null,
    health: digest && found.running && found.port ? { type: 'http', url: `http://${found.ip}:${found.port}/` } : { type: 'running' },
    backup_storage: 'pbs',
    stage_storage: 'hdd2',
    ...found.extra,
  };
}

const hubImages = [
  { name: 'docker.io/library/nginx', description: 'Official build of Nginx.', official: true },
  { name: 'docker.io/vaultwarden/server', description: 'Alternative implementation of the Bitwarden server API in Rust.', official: false },
  { name: 'docker.io/louislam/uptime-kuma', description: 'A fancy self-hosted monitoring tool.', official: false },
  { name: 'docker.io/jellyfin/jellyfin', description: 'The Free Software Media System.', official: false },
  { name: 'docker.io/jellyfin/jellyfin-web', description: '', official: false },
];

const varsByVmid = {
  202: { revision: 'rev-202-a1', env: { DOMAIN: 'https://vault.example.lan', SIGNUPS_ALLOWED: 'false', ADMIN_TOKEN: 'placeholder-token-redacted', TZ: 'Europe/Paris', ROCKET_PORT: '80' }, image: ['ROCKET_PORT'] },
  304: { revision: 'rev-304-b2', env: { ACS_LISTEN: ':7547', ACS_AUTH_KEY: 'placeholder-acs-key-redacted', LOG_LEVEL: 'info' }, image: ['LOG_LEVEL'] },
  905: { revision: 'rev-905-c3', env: { TZ: 'Europe/Paris', FTLCONF_webserver_api_password: 'placeholder-api-redacted', WEB_PORT: '80' }, image: ['WEB_PORT'] },
  9901: { revision: 'rev-9901-d4', env: { APP_URL: 'http://192.0.2.240:8090', HUB_KEY: 'placeholder-hub-key-redacted', TZ: 'Europe/Paris' }, image: ['TZ'] },
};

const backupsByVmid = {
  9901: [
    { volid: 'pbs:backup/ct/9901/2026-12-23T21:47:47Z', time: '2026-12-23T21:47:47Z', tag: '0.21.1', digest: 'sha256:5c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d' },
    { volid: 'pbs:backup/ct/9901/2026-12-18T17:04:12Z', time: '2026-12-18T17:04:12Z', tag: '0.21.0', digest: 'sha256:11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff' },
  ],
  202: [
    { volid: 'pbs:backup/ct/202/2026-12-23T06:12:00Z', time: '2026-12-23T06:12:00Z', tag: '1.32.7', digest: 'sha256:9f2c8d14ab77e01c4b2d89aa03f1c7d4109e2a4b6c8d0e1f2a3b4c5d6e7f8014' },
  ],
  905: [
    { volid: 'pbs:backup/ct/905/2026-12-23T06:18:00Z', time: '2026-12-23T06:18:00Z', tag: '2026.02.0', digest: 'sha256:6d3a1b9e84f2c7103a5e8d9f0123456789abcdef0123456789abcdef01238c90' },
  ],
  304: [],
};

const users = [
  { name: 'admin', role: 'admin', twoFactor: SCENARIO === 'login-totp', created: '2026-12-20T12:00:00Z', lastSeen: nowIso() },
  { name: 'viewer', role: 'viewer', twoFactor: false, created: '2026-12-21T15:30:00Z', lastSeen: '2026-12-22T20:10:00Z' },
];

let serversCfg = SCENARIO.startsWith('setup')
  ? []
  : [{
      id: 'pve1',
      name: 'pve1',
      url: 'https://192.0.2.5:8006',
      host: '192.0.2.5',
      port: 22,
      certificate: 'AB:4C:91:7E:22:0F:14:98:C3:44:72:10:AA:BC:DE:81:3A',
      hostKey: 'SHA256:k9xM3pQ8rT2vW5yZ1aB4cD7eF0gH3jK6lM9nP2qR5sT',
      connected: SCENARIO !== 'stale-host',
      only: '9901, 9900-9949',
    }];

const sessions = new Map();
const pendingTotp = new Map();
let setupDone = !SCENARIO.startsWith('setup');

if (AUTOLOGIN === 'admin' || AUTOLOGIN === 'viewer' || (!['setup', 'setup-insecure', 'login', 'login-totp'].includes(SCENARIO) && AUTOLOGIN !== 'none')) {
  const role = AUTOLOGIN === 'viewer' || SCENARIO === 'viewer' ? 'viewer' : 'admin';
  sessions.set('dev-default-session', users.find((u) => u.role === role) || users[0]);
}

const operations = [
  {
    id: 'n1j5t8r3k2',
    kind: 'update',
    server: 'pve1',
    vmid: 9901,
    name: 'oci-lab-beszel',
    tag: '0.21.1',
    created: '2026-12-18T17:04:00Z',
    step: 'cleanup',
    outcome: 'updated',
    detail: 'Updated from 0.21.0 to 0.21.1 in 1m 08s.',
    resolved: true,
    events: [
      { n: 1, t: '2026-12-18T17:04:01Z', step: 'check', kind: 'step', text: 'Starting step check' },
      { n: 2, t: '2026-12-18T17:04:02Z', step: 'check', kind: 'line', text: 'Mounts mp0 and mp1 verified with backup=1' },
      { n: 3, t: '2026-12-18T17:04:15Z', step: 'image', kind: 'line', text: 'Verified digest sha256:5c1d2e3f...0c1d' },
      { n: 4, t: '2026-12-18T17:05:08Z', step: 'cleanup', kind: 'end', text: 'Completed: updated' },
    ],
  },
  {
    id: 'b8n3v7q2w5',
    kind: 'update',
    server: 'pve1',
    vmid: 202,
    name: 'vaultwarden',
    tag: '1.32.5',
    created: '2026-11-19T22:02:00Z',
    step: 'rollback',
    outcome: 'rolled-back',
    detail: 'Health check returned HTTP 500. Restored snapshot oci-pre-b8n3v7q2w5.',
    resolved: true,
    events: [
      { n: 1, t: '2026-11-19T22:02:01Z', step: 'check', kind: 'step', text: 'Starting step check' },
      { n: 2, t: '2026-11-19T22:03:11Z', step: 'health', kind: 'line', text: 'GET http://192.0.2.202:80/alive -> HTTP 500' },
      { n: 3, t: '2026-11-19T22:03:55Z', step: 'rollback', kind: 'step', text: 'Restoring pre-update snapshot oci-pre-b8n3v7q2w5' },
      { n: 4, t: '2026-11-19T22:04:12Z', step: 'rollback', kind: 'end', text: 'Completed: rolled-back' },
    ],
  },
  {
    id: 'w3c7y5h9u2',
    kind: 'update',
    server: 'pve1',
    vmid: 304,
    name: 'router-acs',
    tag: '0.9.4',
    created: '2026-12-10T20:20:00Z',
    step: 'rollback',
    outcome: 'needs-attention',
    detail: 'Rollback was interrupted. Container left stopped with onboot=0.',
    resolved: false,
    events: [
      { n: 1, t: '2026-12-10T20:20:01Z', step: 'check', kind: 'step', text: 'Starting step check' },
      { n: 2, t: '2026-12-10T20:21:14Z', step: 'sync', kind: 'line', text: 'Sync interrupted unexpectedly' },
      { n: 3, t: '2026-12-10T20:21:55Z', step: 'rollback', kind: 'line', text: 'Run on this host as root:' },
      { n: 4, t: '2026-12-10T20:21:55Z', step: 'rollback', kind: 'line', text: 'pct status 304 && cat /var/lib/oci-console/ops/w3c7y5h9u2/journal.json' },
      { n: 5, t: '2026-12-10T20:21:55Z', step: 'rollback', kind: 'line', text: 'pct restore 304 pbs:backup/ct/304/2026-12-10T20:20:14Z --force 1 --storage local-lvm' },
      { n: 6, t: '2026-12-10T20:21:55Z', step: 'rollback', kind: 'line', text: 'pct set 304 --onboot 1 && pct start 304' },
      { n: 7, t: '2026-12-10T20:21:55Z', step: 'rollback', kind: 'line', text: 'oci-console resolve w3c7y5h9u2' },
      { n: 8, t: '2026-12-10T20:21:55Z', step: 'rollback', kind: 'end', text: 'Completed: needs-attention' },
    ],
  },
  {
    id: 'd4m8k2p9r1',
    kind: 'delete',
    server: 'pve1',
    vmid: 9910,
    name: 'oci-old-test',
    tag: null,
    created: '2026-12-22T18:10:00Z',
    step: 'cleanup',
    outcome: 'deleted',
    detail: 'Deleted after protected backup pbs:backup/ct/9910/2026-12-22T18:10:12Z.',
    resolved: true,
    events: [
      { n: 1, t: '2026-12-22T18:10:01Z', step: 'check', kind: 'step', text: 'Starting check' },
      { n: 2, t: '2026-12-22T18:10:02Z', step: 'check', kind: 'line', text: 'Container is stopped; backup storage pbs is online' },
      { n: 3, t: '2026-12-22T18:10:03Z', step: 'backup', kind: 'step', text: 'Starting backup' },
      { n: 4, t: '2026-12-22T18:10:12Z', step: 'backup', kind: 'line', text: 'Protected backup created: pbs:backup/ct/9910/2026-12-22T18:10:12Z' },
      { n: 5, t: '2026-12-22T18:10:13Z', step: 'destroy', kind: 'step', text: 'Starting destroy' },
      { n: 6, t: '2026-12-22T18:10:16Z', step: 'destroy', kind: 'line', text: 'Destroyed CT 9910 and its disks' },
      { n: 7, t: '2026-12-22T18:10:17Z', step: 'cleanup', kind: 'step', text: 'Starting cleanup' },
      { n: 8, t: '2026-12-22T18:10:18Z', step: 'cleanup', kind: 'end', text: 'Completed: deleted' },
    ],
  },
];

let queue = [];
const sseClients = new Set();

function publicOp(op) {
  const { events, ...rest } = op;
  return rest;
}

// Docker hosts, with containers of every kind.
const dockerHosts = ['no-docker', 'empty'].includes(SCENARIO) || SCENARIO.startsWith('setup') ? [] : (SCENARIO === 'many-hosts' ? ['edge', 'hpbian', 'media', 'pbs', 'pve-r630', 'services', 'truenas'] : ['edge', 'hpbian', 'media', 'services']).map((name, i) => ({ name, address: `192.0.2.${20 + i}`, port: 22, hostKey: `SHA256:${'k9xM3pQ8rT2vW5yZ1aB4cD7eF0gH3jK6lM9nP2qR5s'}${i}`, from: '192.0.2.6' }));
const docked = (host, name, project, image, tag, used, more = {}) => ({
  kind: 'docker', host, name, project, service: project && name.replace(`${project}_`, ''), status: 'running', health: null, image, tag, digest: `sha256:${'5c1d2e3f'.repeat(8)}`,
  ports: [], memory: { used: used * MiB, total: 8 * GiB }, cpu: 0.004, uptime: null, self: false, update: null, checkedAt: null, checkError: null, operation: null, ...more,
});
const dockerApps = [
  docked('edge', 'lab-panel-collector', 'panel', 'docker.io/library/python', '3-alpine', 38, { update: { tag: '3-alpine', digest: `sha256:${'44'.repeat(32)}`, blocked: [] } }),
  docked('edge', 'lab-panel-web', 'panel', 'docker.io/library/nginx', '1.29-alpine', 6, { ports: [{ public: 8088, private: 80 }] }),
  docked('edge', 'tandem', null, 'ghcr.io/serversathome/tandem', 'latest', 128, { ports: [{ public: 8080, private: 8080 }], cpu: 0.02 }),
  docked('services', 'portainer', 'portainer', 'docker.io/portainer/portainer-ce', '2.40.0', 42, { update: { tag: '2.41.0', digest: `sha256:${'41'.repeat(32)}` }, ports: [{ public: 9443, private: 9443 }] }),
  docked('services', 'librenms', 'librenms', 'docker.io/librenms/librenms', '26.11.0', 310, { update: { tag: '26.12.0', digest: `sha256:${'43'.repeat(32)}` }, health: 'healthy', ports: [{ public: 8000, private: 8000 }], cpu: 0.06 }),
  docked('services', 'librenms_db', 'librenms', 'docker.io/library/mariadb', '11.4', 402, { health: 'healthy' }),
  docked('services', 'librenms_redis', 'librenms', 'docker.io/library/redis', '7-alpine', 9),
  docked('services', 'nebula-sync', null, 'ghcr.io/lovelaze/nebula-sync', 'latest', 11, { update: { tag: 'latest', digest: `sha256:${'42'.repeat(32)}` } }),
  docked('services', 'old-test', null, null, null, 0, { status: 'stopped', memory: { used: null, total: null }, cpu: null, digest: null }),
  docked('media', 'jellyfin', null, 'docker.io/jellyfin/jellyfin', '10.11.4', 620, { health: 'healthy', ports: [{ public: 8096, private: 8096 }], cpu: 0.11 }),
  docked('media', 'immich_server', 'immich', 'ghcr.io/immich-app/immich-server', 'v2.4.0', 512, { health: 'unhealthy', ports: [{ public: 2283, private: 2283 }] }),
  docked('media', 'immich_db', 'immich', 'ghcr.io/immich-app/postgres', '14-vectorchord0.4.3', 280, { health: 'healthy' }),
  docked('media', 'oci-console', null, 'localhost/oci-console', 'local', 60, { self: true }),
  docked('hpbian', 'uptime-kuma', 'monitoring', 'docker.io/louislam/uptime-kuma', '1.23.16', 142, { health: 'healthy', ports: [{ public: 3001, private: 3001 }], cpu: 0.02 }),
  docked('hpbian', 'caddy', null, 'docker.io/library/caddy', '2.10.0', 28, { ports: [{ public: 443, private: 443 }], cpu: 0.01 }),
];

// Debian systems: hpbian (Docker host, restart pending), link (72/48), semaphore (up to date), pihole2 (3/1).
function makePkgList(total, security, prefix = 'pkg') {
  const secSamples = [
    ['openssl', '3.5.0-1', '3.5.1-1+deb13u1'],
    ['libssl3t64', '3.5.0-1', '3.5.1-1+deb13u1'],
    ['linux-image-amd64', '6.12.20-1', '6.12.22-1+deb13u1'],
    ['curl', '8.12.1-1', '8.12.1-3+deb13u1'],
    ['libcurl4t64', '8.12.1-1', '8.12.1-3+deb13u1'],
    ['openssh-server', '1:10.0p1-2', '1:10.0p1-5+deb13u1'],
    ['openssh-client', '1:10.0p1-2', '1:10.0p1-5+deb13u1'],
    ['systemd', '257.4-1', '257.5-1+deb13u1'],
    ['ca-certificates', '20250419', '20250419+deb13u1'],
    ['sudo', '1.9.16p2-1', '1.9.16p2-3+deb13u1'],
  ];
  const regSamples = [
    ['tzdata', '2025a-1', '2025b-1'],
    ['apt', '3.0.0', '3.0.1'],
    ['bash', '5.2.37-1', '5.2.37-2'],
    ['nano', '8.3-1', '8.4-1'],
    ['jq', '1.7.1-3', '1.7.1-6'],
    ['git', '1:2.47.2-1', '1:2.47.3-1'],
    ['iproute2', '6.13.0-1', '6.14.0-1'],
    ['rsync', '3.4.1-1', '3.4.1-4'],
  ];
  const out = [];
  for (let i = 0; i < security; i++) {
    if (i < secSamples.length) {
      const [name, from, to] = secSamples[i];
      out.push({ name, from, to, security: true });
    } else {
      out.push({ name: `lib${prefix}-sec-${i + 1}`, from: `1.${i}.0-1`, to: `1.${i}.1+deb13u1`, security: true });
    }
  }
  const normal = Math.max(0, total - security);
  for (let i = 0; i < normal; i++) {
    if (i === 0 && total === 72) {
      out.push({ name: 'linux-headers-6.12.22+deb13-amd64', from: null, to: '6.12.22-1', security: false });
    } else if (i < regSamples.length) {
      const [name, from, to] = regSamples[i];
      out.push({ name, from, to, security: false });
    } else {
      out.push({ name: `${prefix}-util-${i + 1}`, from: `2.${i}.0-1`, to: `2.${i}.2-1`, security: false });
    }
  }
  return out;
}

const debianSystems = SCENARIO.startsWith('setup') || SCENARIO === 'empty'
  ? []
  : [
      ...(dockerHosts.some((h) => h.name === 'hpbian')
        ? [{
            id: 'docker.hpbian',
            host: 'hpbian',
            name: 'hpbian',
            running: true,
            os: 'Debian GNU/Linux 13 (trixie)',
            restart: { kernel: '6.12.22+deb13-amd64', programs: ['dockerd', 'containerd', 'sshd'], asked: true },
            broken: false,
            error: null,
            checkedAt: '2026-12-31T18:00:00Z',
            triedAt: '2026-12-31T18:00:00Z',
            foundAt: '2026-12-01T10:00:00Z',
            operation: null,
            updates: makePkgList(12, 2, 'host'),
          }]
        : []),
      ...(SCENARIO !== 'only-docker'
        ? [
            {
              id: 'lxc.pve1.104',
              server: 'pve1',
              vmid: 104,
              name: 'link',
              running: true,
              os: 'Debian GNU/Linux 12 (bookworm)',
              restart: null,
              broken: false,
              error: null,
              checkedAt: '2026-12-31T18:00:00Z',
              triedAt: '2026-12-31T18:00:00Z',
              foundAt: '2026-12-10T09:00:00Z',
              operation: null,
              updates: makePkgList(72, 48, 'link'),
            },
            {
              id: 'lxc.pve1.105',
              server: 'pve1',
              vmid: 105,
              name: 'semaphore',
              running: true,
              os: 'Debian GNU/Linux 13 (trixie)',
              restart: null,
              broken: false,
              error: null,
              checkedAt: '2026-12-31T18:05:00Z',
              triedAt: '2026-12-31T18:05:00Z',
              foundAt: '2026-12-12T09:00:00Z',
              operation: null,
              updates: [],
            },
            {
              id: 'lxc.pve1.106',
              server: 'pve1',
              vmid: 106,
              name: 'pihole2',
              running: true,
              os: 'Debian GNU/Linux 13 (trixie)',
              restart: null,
              broken: false,
              error: null,
              checkedAt: '2026-12-31T18:10:00Z',
              triedAt: '2026-12-31T18:10:00Z',
              foundAt: '2026-12-15T09:00:00Z',
              operation: null,
              updates: makePkgList(3, 1, 'dns'),
            },
            ...(SCENARIO === 'systems-states'
              ? [
                  {
                    id: 'lxc.pve1.107',
                    server: 'pve1',
                    vmid: 107,
                    name: 'stopped-box',
                    running: false,
                    os: 'Debian GNU/Linux 12 (bookworm)',
                    restart: null,
                    broken: false,
                    error: null,
                    checkedAt: '2026-12-29T12:00:00Z',
                    triedAt: '2026-12-29T12:00:00Z',
                    foundAt: '2026-12-01T09:00:00Z',
                    operation: null,
                    updates: makePkgList(5, 0, 'stop'),
                  },
                  {
                    id: 'lxc.pve1.108',
                    server: 'pve1',
                    vmid: 108,
                    name: 'unchecked-box',
                    running: true,
                    os: 'Debian GNU/Linux 13 (trixie)',
                    restart: null,
                    broken: false,
                    error: null,
                    checkedAt: undefined,
                    triedAt: undefined,
                    foundAt: '2026-12-31T19:00:00Z',
                    operation: null,
                    updates: [],
                  },
                  {
                    id: 'lxc.pve1.109',
                    server: 'pve1',
                    vmid: 109,
                    name: 'error-box',
                    running: true,
                    os: 'Debian GNU/Linux 13 (trixie)',
                    restart: null,
                    broken: false,
                    error: 'apt-get update failed (could not resolve deb.debian.org).',
                    checkedAt: undefined,
                    triedAt: '2026-12-31T19:15:00Z',
                    foundAt: '2026-12-20T09:00:00Z',
                    operation: null,
                    updates: [],
                  },
                  {
                    id: 'lxc.pve1.110',
                    server: 'pve1',
                    vmid: 110,
                    name: 'broken-box',
                    running: true,
                    os: 'Debian GNU/Linux 13 (trixie)',
                    restart: null,
                    broken: true,
                    error: null,
                    checkedAt: '2026-12-31T17:00:00Z',
                    triedAt: '2026-12-31T17:00:00Z',
                    foundAt: '2026-12-18T09:00:00Z',
                    operation: null,
                    updates: [],
                  },
                ]
              : []),
          ]
        : []),
    ];

function publicSystem(sys) {
  const { updates = [], ...rest } = sys;
  return {
    ...rest,
    waiting: updates.length,
    security: updates.filter((u) => u.security).length,
    restart: sys.restart ?? null,
    operation: sys.operation ?? null,
  };
}

let discordConfigured = SCENARIO === 'notifications-set';

const AGENT_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u;
const AGENT_MAX_TOKENS = 20;
const agentsDb = (() => {
  if (SCENARIO === 'empty' || SCENARIO === 'agents-empty') {
    return { tokens: [], activity: [] };
  }
  const now = Date.now();
  return {
    tokens: [
      { id: 'a1b2c3d4e5f6', name: 'Claude', created: now - 14 * 86400e3, lastUsed: now - 18 * 60e3 },
      { id: 'b2c3d4e5f6a1', name: 'agy', created: now - 6 * 86400e3, lastUsed: now - 3 * 3600e3 },
      { id: 'c3d4e5f6a1b2', name: 'Codex', created: now - 2 * 3600e3, lastUsed: null },
    ],
    activity: [
      {
        at: now - 12 * 60e3,
        agent: 'Claude',
        tool: 'update_app',
        target: 'oci:pve1:202',
        error: null,
      },
      {
        at: now - 35 * 60e3,
        agent: 'agy',
        tool: 'run_command',
        target: 'oci:pve1:304: sh -c "grep -rn \'upstream_timeout\' /etc/nginx/conf.d /var/log/nginx/error.log | tail -n 40"',
        error: null,
      },
      {
        at: now - 2 * 3600e3,
        agent: 'Claude',
        tool: 'delete_app',
        target: 'oci:pve1:905',
        error: 'The container is still running on pve1. Stop it cleanly before deleting, and verify no snapshots block backup creation on the target storage.',
      },
      {
        at: now - 5 * 3600e3,
        agent: 'agy',
        tool: 'check_updates',
        target: 'all',
        error: null,
      },
      {
        at: now - 21 * 3600e3,
        agent: 'Claude',
        tool: 'set_variables',
        target: 'oci:pve1:202: LOG_LEVEL, SESSION_TTL, ALLOWED_ORIGINS',
        error: null,
      },
    ],
  };
})();
const publicAgents = () => ({
  tokens: agentsDb.tokens.map(({ id, name, created, lastUsed = null }) => ({ id, name, created, lastUsed })),
  activity: agentsDb.activity,
});

function runSystemOp(sys, kind, id) {
  const isUpdate = kind === 'system-update';
  const step = isUpdate ? 'install' : 'restart';
  const op = {
    id,
    kind,
    system: sys.id,
    name: sys.name,
    vmid: null,
    created: nowIso(),
    step,
    outcome: null,
    detail: '',
    resolved: true,
    events: [{ n: 1, t: nowIso(), step, kind: 'step', text: '' }],
  };
  operations.unshift(op);
  sys.operation = { ...publicOp(op) };
  broadcast('operation', publicOp(op));
  broadcast('overview', getOverview());

  const lines = isUpdate
    ? [
        'Reading package lists...',
        'Building dependency tree...',
        `Upgrading ${sys.updates.length || 0} package(s) on ${sys.name}...`,
        ...sys.updates.slice(0, 6).map((u) => `Unpacking ${u.name} (${u.to}) over (${u.from || 'new'}) ...`),
        'Setting up packages...',
        'Processing triggers for libc-bin ...',
      ]
    : [`Restarting ${sys.name}...`, 'Waiting for system to come back...'];

  let i = 0;
  const tick = () => {
    if (i < lines.length) {
      pushOpEvent(op, step, 'line', lines[i++]);
      setTimeout(tick, 420);
      return;
    }
    if (isUpdate) {
      sys.updates = [];
      sys.broken = false;
      sys.checkedAt = nowIso();
      sys.triedAt = sys.checkedAt;
      sys.error = null;
      if (sys.id === 'lxc.pve1.104') {
        sys.restart = { kernel: '6.12.22+deb13-amd64', programs: ['sshd', 'nginx'], asked: true };
      }
      op.outcome = 'updated';
      op.detail = sys.restart
        ? `Everything was installed. ${sys.name} was not restarted: restart it to use the new version.`
        : 'Everything was installed. No restart is needed.';
    } else {
      sys.restart = null;
      sys.checkedAt = nowIso();
      op.outcome = 'restarted';
      op.detail = `${sys.name} is back.`;
    }
    sys.operation = null;
    pushOpEvent(op, step, 'end', `${op.outcome}: ${op.detail}`);
    broadcast('operation', publicOp(op));
    broadcast('overview', getOverview());
  };
  setTimeout(tick, 350);
  return op;
}

if (debianSystems.some((s) => s.id === 'lxc.pve1.105')) {
  operations.push({
    id: 'syssem01up',
    kind: 'system-update',
    system: 'lxc.pve1.105',
    name: 'semaphore',
    vmid: null,
    created: '2026-12-30T15:10:00Z',
    step: 'install',
    outcome: 'updated',
    detail: 'Everything was installed. No restart is needed.',
    resolved: true,
    events: [
      { n: 1, t: '2026-12-30T15:10:00Z', step: 'install', kind: 'step', text: '' },
      { n: 2, t: '2026-12-30T15:10:03Z', step: 'install', kind: 'line', text: 'Reading package lists...' },
      { n: 3, t: '2026-12-30T15:10:12Z', step: 'install', kind: 'line', text: 'Setting up tzdata (2025b-1) ...' },
      { n: 4, t: '2026-12-30T15:10:18Z', step: 'install', kind: 'end', text: 'updated: Everything was installed. No restart is needed.' },
    ],
  });
}
const dockerSaves = [
  { id: 'saveaaaaaa', time: '2026-12-24T18:10:00Z', tag: '2.39.1', digest: null, bytes: 69 * MiB },
  { id: 'savebbbbbb', time: '2026-12-02T12:30:00Z', tag: '2.39.0', digest: null, bytes: 64 * MiB },
];
const librenmsSaves = [
  { id: 'savecccccc', time: '2026-12-20T09:15:00Z', tag: '26.10.0', digest: null, bytes: 420 * MiB },
];
// Goes through every step; the scenario docker-undo gets a version that does not work.
function runDocker(app, kind, { id, tag, save }) {
  const bad = SCENARIO === 'docker-undo';
  const to = tag ?? [...dockerSaves, ...librenmsSaves].find((s) => s.id === save)?.tag;
  const op = { id, kind: `docker-${kind}`, vmid: null, app: { host: app.host, name: app.name }, name: app.name, tag: to, from: app.tag, created: nowIso(), step: 'new', outcome: null, detail: '', resolved: false, containers: [app.name], kept: [], events: [] };
  operations.unshift(op);
  const steps = ['checking', 'pulling', 'stopping', 'saving', 'saved', 'writing', ...(kind === 'rollback' ? ['restoring'] : []), 'starting', 'testing', ...(bad ? ['undoing', 'undo-restoring', 'starting', 'testing'] : ['tidying'])];
  const say = (type, data) => { for (const c of sseClients) c.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); };
  const next = () => {
    const step = steps.shift();
    if (step) op.step = step;
    else {
      op.outcome = bad ? 'rolled-back' : kind === 'update' ? 'updated' : 'restored';
      op.detail = bad ? `After 180 seconds ${app.name} did not get well. ${app.name} runs ${app.tag} again, with its data as it was.` : `${app.name} runs ${to}.`;
      if (!bad) Object.assign(app, { tag: to, update: null });
    }
    const event = { n: op.events.length + 1, t: nowIso(), step: op.step, kind: step ? 'step' : 'end', text: step ? `Step ${step}` : `${op.outcome}: ${op.detail}` };
    op.events.push(event);
    app.operation = step ? { id, kind: op.kind, step, outcome: null } : null;
    const { events, ...shown } = op;
    say('operation', shown);
    say('log', { operation: id, event });
    say('overview', getOverview());
    if (step) setTimeout(next, 400);
  };
  next();
}
const machineOf = (name) => (SCENARIO === 'no-figures' ? null : {
  os: 'Debian GNU/Linux 13 (trixie)', uptime: 28510, cores: 4, load: [0.5, 1.12, 0.63], cpu: name === 'media' ? 0.12 : 0.03,
  memory: { used: (name === 'media' ? 3.5 : 1.9) * GiB, total: (name === 'media' ? 11.7 : 5.8) * GiB },
  storages: [{ name: '/', used: 13 * GiB, total: 39 * GiB }, { name: '/data', used: (name === 'media' ? 618 : 7) * GiB, total: (name === 'media' ? 1180 : 196) * GiB }],
});
function dockerPart() {
  const down = SCENARIO === 'stale-docker' ? 'media' : null;
  return {
    docker: dockerApps.filter((a) => dockerHosts.some((h) => h.name === a.host)),
    sources: Object.fromEntries(dockerHosts.map((h) => [h.name, { asOf: h.name === down ? '2026-12-23T22:20:00Z' : nowIso(), error: h.name === down ? 'media is taking too long to answer.' : null, machine: machineOf(h.name) }])),
  };
}

function getOverview() {
  const { docker, sources } = dockerPart();
  const systems = debianSystems.map(publicSystem);
  if (SCENARIO === 'only-docker') return { at: nowIso(), servers: [], apps: [], docker, systems, sources: { proxmox: {}, docker: sources }, queue: [] };
  const seen = getProxmox();
  return { ...seen, at: nowIso(), docker, systems, sources: { ...seen.sources, docker: sources } };
}

function getProxmox() {
  return {
    servers: serversCfg.map((s) => ({
      id: s.id,
      name: s.name,
      version: '9.3.1',
      uptime: 3654480,
      host: {
        cpu: 0.14,
        cores: 8,
        load: [0.78, 0.64, 0.59],
        memory: { used: Math.round(29.7 * GiB), total: Math.round(62.5 * GiB) },
        storages: [
          { name: 'hdd1', type: 'dir', used: Math.round(0.35 * 1.8 * TiB), total: Math.round(1.8 * TiB) },
          { name: 'hdd2', type: 'lvmthin', used: Math.round(0.005 * 1.8 * TiB), total: Math.round(1.8 * TiB) },
          { name: 'ssd2', type: 'dir', used: Math.round(0.15 * 434 * GiB), total: 434 * GiB },
          { name: 'local-lvm', type: 'lvmthin', used: Math.round(0.07 * 320 * GiB), total: 320 * GiB },
          { name: 'local', type: 'dir', used: Math.round(0.21 * 94 * GiB), total: 94 * GiB },
        ],
      },
    })),
    apps: apps.map((a) => {
      const { mac, bridge, gateway, health, ephemeral, backup_storage, ...summary } = a;
      return SCENARIO === 'stale-host' && summary.listed ? { ...summary, disks: null } : summary;
    }),
    sources: {
      proxmox: Object.fromEntries(serversCfg.map((s) => [s.id, {
        proxmox: { asOf: '2026-12-23T22:20:00Z', error: SCENARIO === 'stale-proxmox' ? 'Proxmox API timed out after 5s.' : null, late: false },
        host: { asOf: '2026-12-23T22:18:10Z', error: SCENARIO === 'stale-host' ? 'SSH host key verification failed or host is unreachable.' : null, late: false },
      }])),
    },
    queue,
  };
}

function broadcast(event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(frame); } catch { sseClients.delete(res); }
  }
}

setInterval(() => {
  if (sseClients.size > 0) broadcast('overview', getOverview());
}, 5000);

function pushOpEvent(op, step, kind, text) {
  const ev = { n: op.events.length + 1, t: nowIso(), step, kind, text };
  op.events.push(ev);
  broadcast('log', { operation: op.id, event: ev });
}

function startSimulatedOp({ id, kind, server = 'pve1', vmid, name, tag, finalOutcome, onDone }) {
  const steps = STEPS[kind] || STEPS.update;
  const app = apps.find((a) => a.server === server && a.vmid === vmid);
  const op = {
    id,
    kind,
    server,
    vmid,
    name,
    tag: kind === 'delete' ? null : (tag || 'latest'),
    created: nowIso(),
    step: steps[0],
    outcome: null,
    detail: null,
    resolved: false,
    events: [],
  };
  let backupVolid = `pbs:backup/ct/${vmid}/${nowIso().replace(/\.\d+Z$/, 'Z')}`;
  operations.unshift(op);
  if (app) app.operation = { id: op.id, kind: op.kind, step: op.step, outcome: null };
  broadcast('operation', publicOp(op));
  broadcast('overview', getOverview());

  let idx = 0;
  const tick = () => {
    if (idx < steps.length) {
      const step = steps[idx++];
      op.step = step;
      if (app) app.operation = { id: op.id, kind: op.kind, step, outcome: null };
      broadcast('operation', publicOp(op));
      pushOpEvent(op, step, 'step', `Starting ${step}`);
      pushOpEvent(op, step, 'line', `[${name}] ${step} running (mock host stream)`);
      if (step === 'backup') {
        if (kind === 'delete') pushOpEvent(op, step, 'line', `Protected backup created: ${backupVolid}`);
        else pushOpEvent(op, step, 'line', `vzdump ${vmid} --mode stop --storage pbs`);
      }
      if (step === 'destroy') pushOpEvent(op, step, 'line', `Destroyed CT ${vmid} and attached disks`);
      if (step === 'health') pushOpEvent(op, step, 'line', `Health check passed for ${name}`);
      if (SCENARIO === 'rolled-back' && step === 'health') {
        op.step = 'rollback';
        pushOpEvent(op, 'health', 'line', 'Health check failed (HTTP 500) — triggering automatic rollback');
        pushOpEvent(op, 'rollback', 'step', `Restoring snapshot oci-pre-${id}`);
        op.outcome = 'rolled-back';
        op.detail = 'Health check failed; snapshot restored automatically.';
        if (app) app.operation = null;
        pushOpEvent(op, 'rollback', 'end', 'Operation ended: rolled-back');
        broadcast('operation', publicOp(op));
        broadcast('overview', getOverview());
        onDone?.(op.outcome);
        return;
      }
      if (SCENARIO === 'untouched' && step === 'check') {
        op.outcome = 'untouched';
        op.detail = kind === 'delete'
          ? 'The container has snapshots, which backups do not include: pre-upgrade. Delete them first.'
          : 'Installed digest already matches target digest. Container was not stopped.';
        if (app) app.operation = null;
        pushOpEvent(op, 'check', 'line', op.detail);
        pushOpEvent(op, 'check', 'end', 'Operation ended: untouched');
        broadcast('operation', publicOp(op));
        broadcast('overview', getOverview());
        onDone?.(op.outcome);
        return;
      }
      setTimeout(tick, SCENARIO === 'live-update' ? 900 : 550);
    } else {
      const outcome = finalOutcome || (
        kind === 'rollback' ? 'restored'
          : kind === 'variables' ? 'changed'
            : kind === 'create' ? 'created'
              : kind === 'delete' ? 'deleted'
                : 'updated'
      );
      op.outcome = outcome;
      op.detail = kind === 'delete' && outcome === 'deleted'
        ? `Deleted after protected backup ${backupVolid}.`
        : `${kind} completed as ${outcome}.`;
      op.resolved = outcome !== 'needs-attention';
      if (kind === 'delete' && outcome === 'deleted') {
        const idxToRemove = apps.findIndex((a) => a.vmid === vmid);
        if (idxToRemove >= 0) apps.splice(idxToRemove, 1);
      } else if (app) {
        app.operation = outcome === 'needs-attention' ? { id: op.id, kind: op.kind, step: op.step, outcome } : null;
        if (kind === 'update' && outcome === 'updated' && app.update) {
          app.tag = app.update.tag;
          app.digest = app.update.digest;
          app.update = null;
        }
      }
      pushOpEvent(op, op.step, 'end', `Operation ended: ${outcome}`);
      broadcast('operation', publicOp(op));
      broadcast('overview', getOverview());
      onDone?.(outcome);
    }
  };
  setTimeout(tick, 300);
  return op;
}

if (SCENARIO === 'live-update') {
  queue = [
    { id: 'demo9901up', server: 'pve1', vmid: 9901, name: 'oci-lab-beszel', tag: '0.21.2', state: 'running' },
    { id: 'wait0002up', server: 'pve1', vmid: 202, name: 'vaultwarden', tag: '1.32.8', state: 'waiting' },
    { id: 'refu0003up', server: 'pve1', vmid: 304, name: 'router-acs', tag: '0.10.0', state: 'refused', error: 'Mount mp0 has backup=0.' },
    { id: 'skip0004up', server: 'pve1', vmid: 905, name: 'pihole2', tag: '2026.02.1', state: 'skipped' },
  ];
  const op = {
    id: 'demo9901up',
    kind: 'update',
    server: 'pve1',
    vmid: 9901,
    name: 'oci-lab-beszel',
    tag: '0.21.2',
    created: nowIso(),
    step: 'sync',
    outcome: null,
    detail: null,
    resolved: false,
    events: [
      { n: 1, t: nowIso(), step: 'check', kind: 'step', text: 'Starting check' },
      { n: 2, t: nowIso(), step: 'check', kind: 'line', text: 'Verified mounts mp0 (/beszel_data) and mp1 (/extra) backup=1' },
      { n: 3, t: nowIso(), step: 'image', kind: 'step', text: 'Starting image' },
      { n: 4, t: nowIso(), step: 'image', kind: 'line', text: 'skopeo copy docker.io/henrygd/beszel:0.21.2 -> pinned digest' },
      { n: 5, t: nowIso(), step: 'stage', kind: 'step', text: 'Starting stage' },
      { n: 6, t: nowIso(), step: 'stop', kind: 'step', text: 'Container stopped (onboot paused)' },
      { n: 7, t: nowIso(), step: 'backup', kind: 'step', text: 'vzdump 9901 --mode stop --storage pbs' },
      { n: 8, t: nowIso(), step: 'snapshot', kind: 'step', text: 'Snapshot oci-pre-demo9901up created' },
      { n: 9, t: nowIso(), step: 'sync', kind: 'step', text: 'Starting sync' },
      { n: 10, t: nowIso(), step: 'sync', kind: 'line', text: 'rsync -aHAX --numeric-ids --exclude=/beszel_data --exclude=/extra ...' },
    ],
  };
  operations.unshift(op);
  const beszel = apps.find((a) => a.vmid === 9901);
  if (beszel) beszel.operation = { id: op.id, kind: 'update', step: 'sync', outcome: null };
}

if (SCENARIO === 'burst-200') {
  operations.unshift({
    id: 'burst200op',
    kind: 'update',
    server: 'pve1',
    vmid: 9901,
    name: 'oci-lab-beszel',
    tag: '0.21.2',
    created: nowIso(),
    step: 'sync',
    outcome: null,
    detail: null,
    resolved: false,
    events: [{ n: 1, t: nowIso(), step: 'check', kind: 'step', text: 'Starting burst test' }],
  });
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function currentUser(req) {
  const cookies = parseCookies(req);
  if (cookies.oci_session && sessions.has(cookies.oci_session)) return sessions.get(cookies.oci_session);
  if (sessions.has('dev-default-session')) return sessions.get('dev-default-session');
  return null;
}

function send(res, status, body, extra = {}) {
  res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function checkWrite(req) {
  if (req.headers['x-oci-console'] !== '1' || !/^application\/json\b/.test(req.headers['content-type'] || '')) {
    const err = new Error('Missing X-OCI-Console: 1 or application/json header.');
    err.status = 403;
    throw err;
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = url.pathname;

  if (SCENARIO === 'loading-slow' && p.startsWith('/api/')) {
    await new Promise((r) => setTimeout(r, 8000));
  }

  try {
    if (p.startsWith('/api/')) {
      const m = req.method;
      if (m !== 'GET' && m !== 'HEAD') checkWrite(req);

      if (m === 'GET' && p === '/api/health') return send(res, 200, { ok: true });
      if (m === 'GET' && p === '/api/state') {
        const user = currentUser(req);
        return send(res, 200, {
          setup: !setupDone,
          setupOpen: !setupDone,
          user,
          servers: user && SCENARIO !== 'only-docker' ? serversCfg.map((s) => ({ id: s.id, name: s.name || s.id, connected: Boolean(s.connected) })) : [],
          docker: user ? dockerHosts.length : 0,
          secure: SCENARIO !== 'setup-insecure',
        });
      }

      if (m === 'POST' && p === '/api/setup') {
        const body = await readBody(req);
        if (!body.name || !body.password || body.password.length < 10) return send(res, 400, { error: 'Password must be 10–200 characters.' });
        const user = { name: body.name, role: 'admin', twoFactor: false, created: nowIso(), lastSeen: nowIso() };
        users.splice(0, users.length, user);
        setupDone = true;
        const sid = crypto.randomBytes(12).toString('hex');
        sessions.set(sid, user);
        return send(res, 200, { user }, { 'Set-Cookie': `oci_session=${sid}; HttpOnly; SameSite=Strict; Path=/` });
      }

      if (m === 'POST' && p === '/api/login') {
        const body = await readBody(req);
        if (body.token) {
          const u = pendingTotp.get(body.token);
          if (!u || body.code !== '123456') return send(res, 401, { error: 'Invalid verification code (fake API expects 123456).' });
          pendingTotp.delete(body.token);
          const sid = crypto.randomBytes(12).toString('hex');
          sessions.set(sid, u);
          return send(res, 200, { user: u }, { 'Set-Cookie': `oci_session=${sid}; HttpOnly; SameSite=Strict; Path=/` });
        }
        const u = users.find((x) => x.name === body.name);
        if (!u || !body.password) return send(res, 401, { error: 'Invalid username or password.' });
        if (u.twoFactor) {
          const tok = crypto.randomBytes(8).toString('hex');
          pendingTotp.set(tok, u);
          return send(res, 200, { needCode: true, token: tok });
        }
        const sid = crypto.randomBytes(12).toString('hex');
        sessions.set(sid, u);
        return send(res, 200, { user: u }, { 'Set-Cookie': `oci_session=${sid}; HttpOnly; SameSite=Strict; Path=/` });
      }

      if (m === 'POST' && p === '/api/logout') {
        const cookies = parseCookies(req);
        if (cookies.oci_session) sessions.delete(cookies.oci_session);
        sessions.delete('dev-default-session');
        return send(res, 200, { ok: true }, { 'Set-Cookie': 'oci_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
      }

      const user = currentUser(req);
      if (!user) return send(res, 401, { error: 'Sign in first.' });
      const isAdmin = user.role === 'admin';
      const requireAdmin = () => { if (!isAdmin) { const e = new Error('Your account can only look.'); e.status = 403; throw e; } };

      if (m === 'POST' && p === '/api/account/password') {
        const body = await readBody(req);
        if (!body.password || body.password.length < 10) return send(res, 400, { error: 'New password must be 10–200 characters.' });
        sessions.clear();
        return send(res, 200, { ok: true }, { 'Set-Cookie': 'oci_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
      }
      if (m === 'POST' && p === '/api/account/totp') {
        return send(res, 200, { secret: 'JBSWY3DPEHPK3PXP', uri: `otpauth://totp/OCI%20Console:${encodeURIComponent(user.name)}?secret=JBSWY3DPEHPK3PXP&issuer=OCI%20Console` });
      }
      if (m === 'POST' && p === '/api/account/totp/confirm') {
        const body = await readBody(req);
        if (body.code !== '123456') return send(res, 400, { error: 'Invalid code (fake API expects 123456).' });
        user.twoFactor = true;
        return send(res, 200, { ok: true });
      }
      if (m === 'DELETE' && p === '/api/account/totp') {
        user.twoFactor = false;
        return send(res, 200, { ok: true });
      }

      if (p === '/api/users') {
        requireAdmin();
        if (m === 'GET') return send(res, 200, users);
        if (m === 'POST') {
          const body = await readBody(req);
          if (!body.name || !body.password || body.password.length < 10) return send(res, 400, { error: 'Name and 10+ char password required.' });
          const nu = { name: body.name, role: body.role === 'admin' ? 'admin' : 'viewer', twoFactor: false, created: nowIso(), lastSeen: null };
          users.push(nu);
          return send(res, 200, users);
        }
      }
      const userMatch = p.match(/^\/api\/users\/([^/]+)$/);
      if (userMatch) {
        requireAdmin();
        const name = decodeURIComponent(userMatch[1]);
        const target = users.find((u) => u.name === name);
        if (!target) return send(res, 404, { error: 'User not found.' });
        if (m === 'PUT') {
          const body = await readBody(req);
          if (body.role) target.role = body.role === 'admin' ? 'admin' : 'viewer';
          if (body.resetTwoFactor) target.twoFactor = false;
          return send(res, 200, users);
        }
        if (m === 'DELETE') {
          const idx = users.indexOf(target);
          if (idx >= 0) users.splice(idx, 1);
          return send(res, 200, users);
        }
      }

      const pendingServerProbes = globalThis.__fakeServerProbes ??= new Map();
      const LEAVE_PVE_CMD = 'sed -i "/oci-console remote/d" "$(readlink -f /root/.ssh/authorized_keys)"; pveum user token remove oci-console@pve console';
      if (p === '/api/servers') {
        requireAdmin();
        if (m === 'GET') return send(res, 200, serversCfg);
        if (m === 'POST') {
          const body = await readBody(req);
          const offered = pendingServerProbes.get(body.publicKey);
          if (!offered || String(body.url || '').includes('192.0.2.98')) {
            return send(res, 400, { error: 'That key is not valid any more. Start again with the address.' });
          }
          offered.tries += 1;
          if (offered.host === '192.0.2.99' && offered.tries === 1) {
            return send(res, 409, { error: 'The command has not been run on that server yet.' });
          }
          const host = new URL(body.url).hostname;
          const existing = body.id ? serversCfg.find((s) => s.id === body.id) : null;
          if (body.id && !existing) return send(res, 404, { error: 'There is no such server.' });
          let id = existing?.id;
          if (!id) {
            let n = 1;
            while (serversCfg.some((s) => s.id === `pve${n}`)) n += 1;
            id = `pve${n}`;
          }
          const next = {
            id,
            name: existing?.name || id,
            url: body.url,
            host,
            port: Number(body.port || 22),
            certificate: body.certificate,
            hostKey: body.hostKey,
            connected: true,
            only: existing?.only ?? null,
          };
          if (existing) Object.assign(existing, next);
          else serversCfg.push(next);
          pendingServerProbes.delete(body.publicKey);
          broadcast('overview', getOverview());
          return send(res, 200, { ok: true, id: next.id, name: next.name, warnings: [] });
        }
      }
      const gonePve = m === 'DELETE' && p.match(/^\/api\/servers\/([a-z0-9-]+)$/);
      if (gonePve) {
        requireAdmin();
        const at = serversCfg.findIndex((s) => s.id === gonePve[1]);
        if (at < 0) return send(res, 404, { error: 'There is no such server.' });
        if (queue.some((q) => q.server === gonePve[1] && ['waiting', 'running'].includes(q.state))) {
          return send(res, 409, { error: `An operation is running or waiting on ${serversCfg[at].name}. Try again when it ends.` });
        }
        const [removed] = serversCfg.splice(at, 1);
        for (let i = apps.length - 1; i >= 0; i--) {
          if (apps[i].server === removed.id) apps.splice(i, 1);
        }
        broadcast('overview', getOverview());
        const needsManual = removed.id === 'pve2' || !removed.connected;
        return send(res, 200, { ok: true, command: needsManual ? LEAVE_PVE_CMD : null });
      }
      if (m === 'POST' && p === '/api/servers/probe') {
        requireAdmin();
        const body = await readBody(req);
        let host = '192.0.2.5';
        try { host = new URL(body.url).hostname; } catch {}
        const port = Number(body.port || 22);
        const publicKey = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${crypto.randomBytes(18).toString('base64').replace(/[^A-Za-z0-9]/g, 'A').slice(0, 42)} oci-console-setup`;
        pendingServerProbes.set(publicKey, { host, port, tries: 0 });
        return send(res, 200, {
          url: body.url,
          host,
          port,
          certificate: { fingerprint: 'AB:4C:91:7E:22:0F:14:98:C3:44:72:10:AA:BC:DE:81:3A', name: `${host}.lab.example`, until: '2027-12-23T00:00:00Z' },
          hostKey: 'SHA256:k9xM3pQ8rT2vW5yZ1aB4cD7eF0gH3jK6lM9nP2qR5sT',
          publicKey,
          command: `install -d -m 700 /root/.ssh && printf '\\n%s\\n' '${publicKey}' >> "$(readlink -f /root/.ssh/authorized_keys)"`,
        });
      }
      if (p === '/api/docker/hosts') {
        requireAdmin();
        const state = dockerPart().sources;
        const shown = (h) => ({ ...h, connected: !state[h.name]?.error, error: state[h.name]?.error ?? null });
        if (m === 'GET') return send(res, 200, dockerHosts.map(shown));
        if (m === 'POST') {
          const { name, address, port, hostKey } = await readBody(req);
          await new Promise((r) => setTimeout(r, 600));
          if (dockerHosts.some((h) => h.name === name)) return send(res, 409, { error: `There is already a Docker host called ${name}.` });
          if (name === 'nokey') return send(res, 503, { error: "The Docker host no longer accepts the console's key. Remove it in Settings and add it again." });
          dockerHosts.push({ name, address, port, hostKey, from: '192.0.2.6' });
          return send(res, 200, shown(dockerHosts.at(-1)));
        }
      }
      if (m === 'POST' && p === '/api/docker/hosts/probe') {
        requireAdmin();
        const { address } = await readBody(req);
        await new Promise((r) => setTimeout(r, 400));
        if (address === '192.0.2.99') return send(res, 503, { error: 'The host does not answer over SSH (EHOSTUNREACH).' });
        const publicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExampleExampleEx oci-console';
        return send(res, 200, { hostKey: 'SHA256:q7wE2rT5yU8iO1pA4sD7fG0hJ3kL6zX9cV2bN5mQ8wE', name: address === '192.0.2.30' ? 'pruebas' : '', publicKey, command: `sudo install -d -m 700 /root/.ssh && printf '\\n%s\\n' 'restrict ${publicKey}' | sudo tee -a /root/.ssh/authorized_keys >/dev/null` });
      }
      const goneHost = m === 'DELETE' && p.match(/^\/api\/docker\/hosts\/([a-z0-9-]+)$/);
      if (goneHost) {
        requireAdmin();
        const at = dockerHosts.findIndex((h) => h.name === goneHost[1]);
        if (at < 0) return send(res, 404, { error: 'There is no such Docker host.' });
        dockerHosts.splice(at, 1);
        return send(res, 200, { ok: true, command: goneHost[1] === 'media' ? "sudo sed -i '\\#AAAAC3NzaC1lZDI1NTE5#d' /root/.ssh/authorized_keys" : null });
      }
      const one = p.match(/^\/api\/docker\/([a-z0-9-]+)\/([\w.-]+)(\/logs|\/power|\/tags|\/review|\/saves|\/update|\/rollback)?$/);
      if (one) {
        const found = dockerApps.find((a) => a.host === one[1] && a.name === one[2]);
        if (one[3]) requireAdmin();
        if (!found) return send(res, 404, { error: `There is no container ${one[2]} on ${one[1]}.` });
        if (one[3] === '/tags') {
          const delay = Number(process.env.FAKE_TAGS_DELAY_MS || 0);
          if (delay > 0) await new Promise((r) => setTimeout(r, delay));
          return send(res, 200, { tags: [found.update?.tag, found.tag].filter((v, i, all) => v && all.indexOf(v) === i) });
        }
        if (one[3] === '/saves') return send(res, 200, { saves: found.name === 'portainer' ? dockerSaves : found.name === 'librenms' ? librenmsSaves : [], kept: SCENARIO === 'docker-kept' ? [{ operation: 'keptkeptke', path: '/srv/portainer.oci-console-keptkeptke' }] : [] });
        if (one[3] === '/review') {
          await new Promise((r) => setTimeout(r, Number(process.env.FAKE_REVIEW_DELAY_MS || 500)));
          const allSaves = found.name === 'librenms' ? librenmsSaves : dockerSaves;
          const save = allSaves.find((s) => s.id === url.searchParams.get('save'));
          const base = `/srv/${found.project || found.name}`;
          const helpers = found.name === 'librenms'
            ? [
                { project: 'librenms', service: 'db', container: 'librenms_db', id: 'db'.repeat(32), ref: 'docker.io/library/mariadb:11.4', image_id: `sha256:${'d1'.repeat(32)}`, restart: 'unless-stopped', data: `${base}/db` },
                { project: 'librenms', service: 'redis', container: 'librenms_redis', id: 're'.repeat(32), ref: 'docker.io/library/redis:7-alpine', image_id: `sha256:${'r1'.repeat(32)}`, restart: 'unless-stopped' },
              ]
            : [];
          return send(res, 200, {
            host: found.host, name: found.name, revision: 'e'.repeat(64), services: [{ service: 'app', container: found.name }], from: { tag: found.tag },
            to: save ? { tag: save.tag, digest: null, save: save.id } : { tag: url.searchParams.get('tag'), digest: found.update?.digest ?? found.digest },
            helpers,
            saved: [
              { source: `${base}/data`, target: '/data', bytes: 71 * MiB },
              ...(found.name === 'librenms' ? [{ source: `${base}/db`, target: '/var/lib/mysql', bytes: 349 * MiB }] : []),
            ],
            outside: found.name === 'portainer' ? [{ source: '/mnt/films', target: '/films', reason: 'network' }, { source: `${base}/shared`, target: '/shared', reason: 'shared' }] : [],
            changed: found.name === 'portainer' ? ['/etc/app.conf', '/root/.cache-of-something/with/a/long/path/file.db'] : [], needs: 2 * GiB, free: 60 * GiB, ports: [found.ports?.[0]?.public || 9443],
            problems: [],
          });
        }
        if (one[3] === '/update' || one[3] === '/rollback') {
          const body = await readBody(req);
          runDocker(found, one[3].slice(1), body);
          return send(res, 200, { operation: body.id });
        }
        if (one[3] === '/logs') {
          return send(res, 200, { lines: Array.from({ length: found.status === 'stopped' ? 0 : 60 }, (_, i) => ({ t: new Date(Date.now() - (60 - i) * 4000).toISOString(), stream: i % 9 ? 'stdout' : 'stderr', text: i % 9 ? `level=info msg="request served" path=/api/status/${i} ms=${i * 3}` : 'level=warn msg="a long line to see how it wraps on a small screen, with a path /var/lib/something/quite/long/and/more"' })) });
        }
        if (one[3] === '/power' && m === 'POST') {
          const { action } = await readBody(req);
          await new Promise((r) => setTimeout(r, 700));
          if (found.name === 'old-test') return send(res, 502, { error: 'Docker answered: driver failed programming external connectivity: port is already allocated' });
          found.status = action === 'stop' ? 'stopped' : 'running';
          return send(res, 200, { ok: true });
        }
        return send(res, 200, {
          ...found, asOf: nowIso(), uptime: found.status === 'running' ? 273600 : null,
          mounts: found.name === 'nebula-sync' ? [] : [{ type: 'volume', source: `${found.name}_data`, target: '/data', readOnly: false }, { type: 'bind', source: '/etc/localtime', target: '/etc/localtime', readOnly: true }],
          networks: [{ name: `${found.project || 'bridge'}_default`, ip: '172.18.0.2' }],
        });
      }

      if (m === 'GET' && p === '/api/overview') {
        if (SCENARIO === 'error') return send(res, 503, { error: 'Cannot reach Proxmox host or host helper service.' });
        return send(res, 200, getOverview());
      }

      if (m === 'GET' && p === '/api/live') {
        if (SCENARIO === 'error') return send(res, 503, { error: 'Live stream unavailable.' });
        res.writeHead(200, {
          ...HEADERS,
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
        });
        res.write(`event: overview\ndata: ${JSON.stringify(getOverview())}\n\n`);
        sseClients.add(res);
        if (SCENARIO === 'burst-200') {
          setTimeout(() => {
            let frames = '';
            for (let i = 2; i <= 201; i++) {
              const ev = { n: i, t: nowIso(), step: 'sync', kind: 'line', text: `burst line #${i}` };
              frames += `event: log\ndata: ${JSON.stringify({ operation: 'burst200op', event: ev })}\n\n`;
            }
            try { res.write(frames); } catch {}
          }, 600);
        }
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (m === 'GET' && p === '/api/usage') {
        if (SCENARIO === 'error') return send(res, 503, { error: 'Usage source unavailable.' });
        return send(res, 200, {
          groups: [
            { name: 'immich', kind: 'docker', where: 'media', memory: 2148 * MiB, single: false, parts: [{ name: 'server', memory: 1289 * MiB }, { name: 'postgres', memory: 638 * MiB }, { name: 'machine-learning', memory: 194 * MiB }, { name: 'redis', memory: 27 * MiB }] },
            { name: 'jellyfin', kind: 'docker', where: 'media', memory: 630 * MiB, single: true, parts: [{ name: 'jellyfin', memory: 630 * MiB }] },
            { name: 'librenms', kind: 'docker', where: 'services', memory: 574 * MiB, single: false, parts: [{ name: 'db', memory: 200 * MiB }, { name: 'web', memory: 104 * MiB }, { name: 'syslogng', memory: 73 * MiB }, { name: 'dispatcher', memory: 72 * MiB }, { name: 'redis', memory: 69 * MiB }, { name: 'snmptrapd', memory: 56 * MiB }] },
            { name: 'flaresolverr', kind: 'docker', where: 'media', memory: 358 * MiB, single: true, parts: [{ name: 'flaresolverr', memory: 358 * MiB }] },
            { name: 'syncthing', kind: 'docker', where: 'services', memory: 348 * MiB, single: true, parts: [{ name: 'syncthing', memory: 348 * MiB }] },
            { name: 'jellyseerr', kind: 'docker', where: 'media', memory: 207 * MiB, single: true, parts: [{ name: 'jellyseerr', memory: 207 * MiB }] },
            { name: 'prowlarr', kind: 'docker', where: 'media', memory: 199 * MiB, single: true, parts: [{ name: 'prowlarr', memory: 199 * MiB }] },
            { name: 'radarr', kind: 'docker', where: 'media', memory: 172 * MiB, single: true, parts: [{ name: 'radarr', memory: 172 * MiB }] },
            { name: 'homelan-dashboard', kind: 'docker', where: 'services', memory: 163 * MiB, single: false, parts: [{ name: 'status-probe', memory: 114 * MiB }, { name: 'api', memory: 44 * MiB }, { name: 'web', memory: 5 * MiB }] },
            { name: 'sonarr', kind: 'docker', where: 'media', memory: 162 * MiB, single: true, parts: [{ name: 'sonarr', memory: 162 * MiB }] },
            { name: 'notes-couchdb', kind: 'docker', where: 'services', memory: 102 * MiB, single: true, parts: [{ name: 'notes-couchdb', memory: 102 * MiB }] },
            { name: 'portainer', kind: 'docker', where: 'services', memory: 55 * MiB, single: true, parts: [{ name: 'portainer', memory: 55 * MiB }] },
            { name: 'beszel', kind: 'docker', where: 'services', memory: 49 * MiB, single: false, parts: [{ name: 'beszel', memory: 35 * MiB }, { name: 'beszel-ro-api', memory: 14 * MiB }] },
            { name: 'portainer_agent', kind: 'docker', where: 'media', memory: 46 * MiB, single: true, parts: [{ name: 'portainer_agent', memory: 46 * MiB }] },
            { name: 'qbittorrent', kind: 'docker', where: 'media', memory: 32 * MiB, single: true, parts: [{ name: 'qbittorrent', memory: 32 * MiB }] },
            { name: 'router-acs', kind: 'oci', where: 'pve1', memory: Math.round(18.4 * MiB), single: true, parts: [{ name: 'router-acs', memory: Math.round(18.4 * MiB) }] },
            { name: 'vaultwarden', kind: 'oci', where: 'pve1', memory: Math.round(16.8 * MiB), single: true, parts: [{ name: 'vaultwarden', memory: Math.round(16.8 * MiB) }] },
            { name: 'nebula-sync', kind: 'docker', where: 'services', memory: 13 * MiB, single: true, parts: [{ name: 'nebula-sync', memory: 13 * MiB }] },
            { name: 'oci-custom-demo', kind: 'oci', where: 'pve1', memory: Math.round(12.2 * MiB), single: true, parts: [{ name: 'oci-custom-demo', memory: Math.round(12.2 * MiB) }] },
            { name: 'pihole2', kind: 'oci', where: 'pve1', memory: Math.round(11.6 * MiB), single: true, parts: [{ name: 'pihole2', memory: Math.round(11.6 * MiB) }] },
            { name: 'oci-lab-beszel', kind: 'oci', where: 'pve1', memory: Math.round(8.9 * MiB), single: true, parts: [{ name: 'oci-lab-beszel', memory: Math.round(8.9 * MiB) }] },
            { name: 'tailscale-proxy', kind: 'docker', where: 'media', memory: 2 * MiB, single: true, parts: [{ name: 'tailscale-proxy', memory: 2 * MiB }] },
          ],
          sources: [
            { name: 'pve1', error: SCENARIO === 'stale-proxmox' ? 'Proxmox API unreachable.' : null },
            { name: 'services', error: null },
            { name: 'media', error: null },
          ],
        });
      }

      if (p === '/api/version' || (m === 'POST' && p === '/api/version/check')) {
        if (m === 'POST') requireAdmin();
        return send(res, 200, {
          current: '1.0.0', enabled: true, everyHours: 12, latest: '1.0.1', available: true, notes: '- An example of what is new.',
          url: 'https://github.com/juniorbarchini-oss/nucleus/releases', checkedAt: new Date().toISOString(), error: null,
          programs: Object.fromEntries(serversCfg.map((s) => [s.id, { version: '1.0.0', state: 'current', error: null }])), self: null,
        });
      }

      if (m === 'POST' && p === '/api/versions/check') {
        requireAdmin();
        const body = await readBody(req);
        if (body.vmid != null && !body.server) return send(res, 400, { error: 'A server is required with vmid.' });
        return send(res, 200, {
          checked: apps
            .filter((a) => a.listed && a.image && (!body.server || a.server === body.server) && (body.vmid == null || a.vmid === Number(body.vmid)))
            .map((a) => ({ server: a.server, vmid: a.vmid, error: a.vmid === 304 ? 'Private registry requires staged archive.' : null })),
        });
      }

      const srvCandMatch = p.match(/^\/api\/servers\/([^/]+)\/candidates$/);
      if (m === 'GET' && srvCandMatch) {
        requireAdmin();
        const serverId = decodeURIComponent(srvCandMatch[1]);
        const unmanaged = apps
          .filter((a) => a.server === serverId && !a.listed)
          .map((a) => ({ vmid: a.vmid, name: a.name, ip: a.ip, data_paths: ['/data'], allowed: a.allowed }));
        return send(res, 200, {
          candidates: [
            ...importCases.filter((c) => !apps.some((a) => a.server === serverId && a.vmid === c.vmid))
              .map((c) => ({ vmid: c.vmid, name: c.name, ip: c.ip, data_paths: ['/data'], allowed: true })),
            ...unmanaged,
            { vmid: 205, name: 'legacy-oci-app', ip: '192.0.2.205', data_paths: ['/config'], allowed: false },
          ],
        });
      }

      const candidateMatch = p.match(/^\/api\/servers\/([^/]+)\/candidates\/(\d+)$/);
      if (m === 'GET' && candidateMatch) {
        requireAdmin();
        const serverId = decodeURIComponent(candidateMatch[1]);
        const vmid = Number(candidateMatch[2]);
        const app = apps.find((a) => a.server === serverId && a.vmid === vmid && !a.listed && a.allowed);
        const found = importCases.find((c) => c.vmid === vmid)
          || (app && { vmid, name: app.name, ip: app.ip, running: app.status === 'running', images: [], tags: [] });
        if (!found) return send(res, 404, { error: `Container ${vmid} cannot be managed by Nucleus on this host.` });
        await new Promise((r) => setTimeout(r, found.delay || 700));
        return send(res, 200, identify(found, url.searchParams.get('image'), url.searchParams.get('tag')));
      }

      const versionMatch = p.match(/^\/api\/servers\/([^/]+)\/candidates\/(\d+)\/version$/);
      if (m === 'GET' && versionMatch) {
        requireAdmin();
        const found = importCases.find((c) => c.vmid === Number(versionMatch[2]));
        const image = url.searchParams.get('image');
        await new Promise((r) => setTimeout(r, 3000));
        if (found?.search === 'fail') return send(res, 502, { error: 'It takes too long to compare the files.' });
        const tag = !found?.images.includes(image) || found.search === 'none' ? null : found.search || found.proven || found.tags[1];
        if (!tag) return send(res, 200, { vmid: found?.vmid, image, tag: null, digest: null });
        const names = found.closest ? ['/crontab.txt'] : [];
        return send(res, 200, { vmid: found.vmid, image, tag, digest: identify(found, image, tag).digest, files: 3068, changed: names.length, extra: 0, names, extra_names: [] });
      }

      // Which version it really runs: the proven one, or the second of the list. The last one cannot be compared.
      const compareMatch = p.match(/^\/api\/servers\/([^/]+)\/candidates\/(\d+)\/compare$/);
      if (m === 'GET' && compareMatch) {
        requireAdmin();
        const found = importCases.find((c) => c.vmid === Number(compareMatch[2]));
        const [image, digest] = ['image', 'digest'].map((k) => url.searchParams.get(k));
        await new Promise((r) => setTimeout(r, 1200));
        const tag = found?.tags.find((t) => identify(found, image, t).digest === digest);
        if (!tag || tag === found.tags.at(-1)) return send(res, 502, { error: 'This version is too big to compare its files.' });
        const names = tag === (found.search || found.proven || found.tags[1]) ? [] : Array.from({ length: 20 }, (_, i) => `/app/server/part-${i + 1}.js`);
        return send(res, 200, { vmid: found.vmid, image, digest, files: 6104, changed: names.length && 214, extra: names.length && 2, names, extra_names: names.length ? ['/app/server/later-1.js', '/app/server/later-2.js'] : [] });
      }

      // Search for "fail" to see Docker Hub not answering.
      if (m === 'GET' && p === '/api/images') {
        requireAdmin();
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();
        if (q.length < 2 || q.length > 60) return send(res, 400, { error: 'Search for 2 to 60 characters.' });
        await new Promise((r) => setTimeout(r, 400));
        if (q.includes('fail')) return send(res, 502, { error: 'Docker Hub did not answer the search.' });
        return send(res, 200, { images: hubImages.filter((i) => i.name.includes(q)) });
      }

      if (m === 'GET' && /^\/api\/servers\/[^/]+\/image$/.test(p)) {
        requireAdmin();
        const image = url.searchParams.get('image') || 'docker.io/louislam/uptime-kuma';
        const tag = url.searchParams.get('tag') || '1.23.16';
        return send(res, 200, {
          image,
          tag,
          digest: 'sha256:aa11bb22cc33dd44ee55ff6600112233445566778899aabbccddeeff00112233',
          env: { NODE_ENV: 'production', UPTIME_KUMA_PORT: '3001' },
          entrypoint: ['/usr/bin/dumb-init', '--', 'node', 'server/server.js'],
          volumes: ['/app/data'],
          ports: ['3001/tcp'],
          user: '0:0',
          cwd: '/app',
          signal: 'SIGTERM',
        });
      }

      if (m === 'GET' && /^\/api\/servers\/[^/]+\/options$/.test(p)) {
        requireAdmin();
        return send(res, 200, {
          storages: [
            { name: 'local-lvm', type: 'lvmthin', free: 297 * GiB, apps: true, backups: false },
            { name: 'hdd2', type: 'lvmthin', free: 1790 * GiB, apps: true, backups: false },
            { name: 'ssd2', type: 'dir', free: 368 * GiB, apps: true, backups: true },
            { name: 'pbs', type: 'pbs', free: 900 * GiB, apps: false, backups: true },
          ],
          bridges: ['vmbr0', 'vmbr1'],
          nextVmid: 9920,
          gateway: '192.0.2.1',
          prefix: 24,
        });
      }

      const srvAppsMatch = p.match(/^\/api\/servers\/([^/]+)\/apps$/);
      if (m === 'POST' && srvAppsMatch) {
        requireAdmin();
        const serverId = decodeURIComponent(srvAppsMatch[1]);
        const body = await readBody(req);
        const op = startSimulatedOp({ id: body.id, kind: 'create', server: serverId, vmid: Number(body.vmid), name: body.name, tag: body.tag });
        return send(res, 200, { operation: op.id });
      }

      if (m === 'POST' && p === '/api/queue') {
        requireAdmin();
        const body = await readBody(req);
        for (const item of body.items || []) {
          const app = apps.find((a) => a.server === item.server && a.vmid === Number(item.vmid));
          if (!app) continue;
          queue.push({ id: item.id, server: app.server, vmid: app.vmid, name: app.name, tag: item.tag, state: 'waiting' });
        }
        const first = queue.find((q) => q.state === 'waiting');
        if (first && !queue.some((q) => q.state === 'running')) {
          first.state = 'running';
          startSimulatedOp({
            id: first.id,
            kind: 'update',
            server: first.server,
            vmid: first.vmid,
            name: first.name,
            tag: first.tag,
            onDone: () => {
              queue = queue.filter((q) => q.id !== first.id);
              broadcast('overview', getOverview());
            },
          });
        }
        return send(res, 200, { queue });
      }

      const qMatch = p.match(/^\/api\/queue\/([^/]+)$/);
      if (m === 'DELETE' && qMatch) {
        requireAdmin();
        queue = queue.filter((q) => !(q.id === qMatch[1] && q.state === 'waiting'));
        return send(res, 200, { queue });
      }

      if (m === 'GET' && p === '/api/systems') {
        return send(res, 200, { systems: debianSystems.map(publicSystem) });
      }
      if (m === 'POST' && p === '/api/systems/check') {
        requireAdmin();
        const body = await readBody(req);
        if (body.system) {
          const found = debianSystems.find((s) => s.id === body.system);
          if (!found) return send(res, 404, { error: 'There is no such system.' });
          if (found.running) {
            found.triedAt = nowIso();
            if (!found.error) found.checkedAt = found.triedAt;
          }
        } else {
          const now = nowIso();
          for (const s of debianSystems) {
            if (!s.running) continue;
            s.triedAt = now;
            if (!s.error) s.checkedAt = now;
          }
        }
        broadcast('overview', getOverview());
        return send(res, 200, { systems: debianSystems.map(publicSystem) });
      }
      const sysMatch = p.match(/^\/api\/systems\/([^/]+)(\/update|\/restart)?$/);
      if (sysMatch) {
        const sysId = decodeURIComponent(sysMatch[1]);
        const sys = debianSystems.find((s) => s.id === sysId);
        if (!sys) return send(res, 404, { error: 'There is no such system.' });
        const action = sysMatch[2] || '';
        if (!action && m === 'GET') {
          return send(res, 200, { ...publicSystem(sys), updates: sys.updates || [] });
        }
        if (action === '/update' && m === 'POST') {
          requireAdmin();
          const body = await readBody(req);
          if (!sys.running) return send(res, 409, { error: `${sys.name} is off.` });
          if (sys.operation) return send(res, 409, { error: `An operation is running on ${sys.name}. Try again when it ends.` });
          const op = runSystemOp(sys, 'system-update', body.id);
          return send(res, 200, { operation: op.id });
        }
        if (action === '/restart' && m === 'POST') {
          requireAdmin();
          const body = await readBody(req);
          if (body.confirm !== sys.name) return send(res, 400, { error: `Type the name, ${sys.name}, to restart it.` });
          if (!sys.running) return send(res, 409, { error: `${sys.name} is off.` });
          if (sys.operation) return send(res, 409, { error: `An operation is running on ${sys.name}. Try again when it ends.` });
          const op = runSystemOp(sys, 'system-restart', body.id);
          return send(res, 200, { operation: op.id });
        }
      }

      if (p === '/api/notifications') {
        requireAdmin();
        if (m === 'GET') return send(res, 200, { discord: discordConfigured });
        if (m === 'POST') {
          const body = await readBody(req);
          const address = typeof body.discord === 'string' ? body.discord.trim() : '';
          if (!/^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(address)) {
            return send(res, 400, { error: 'That is not the address of a Discord webhook.' });
          }
          discordConfigured = true;
          return send(res, 200, { discord: true });
        }
        if (m === 'DELETE') {
          discordConfigured = false;
          return send(res, 200, { discord: false });
        }
      }
      if (m === 'POST' && p === '/api/notifications/test') {
        requireAdmin();
        if (!discordConfigured) return send(res, 409, { error: 'There is no Discord webhook yet.' });
        return send(res, 200, { ok: true });
      }

      if (p === '/api/agents') {
        requireAdmin();
        if (m === 'GET') return send(res, 200, publicAgents());
        if (m === 'POST') {
          const body = await readBody(req);
          const text = typeof body.name === 'string' ? body.name.trim() : '';
          if (!AGENT_NAME_RE.test(text)) {
            return send(res, 400, { error: 'Use a name of up to 40 letters, numbers, spaces, dots or dashes.' });
          }
          if (agentsDb.tokens.some((t) => t.name.toLowerCase() === text.toLowerCase())) {
            return send(res, 400, { error: 'There is already a token with that name.' });
          }
          if (agentsDb.tokens.length >= AGENT_MAX_TOKENS) {
            return send(res, 400, { error: `There can be ${AGENT_MAX_TOKENS} tokens at most.` });
          }
          const token = `nucleus_${crypto.randomBytes(32).toString('base64url')}`;
          const made = { id: crypto.randomBytes(6).toString('hex'), name: text, created: Date.now(), lastUsed: null };
          agentsDb.tokens.push(made);
          return send(res, 200, { ...made, token });
        }
      }
      const agentMatch = p.match(/^\/api\/agents\/([^/]+)$/);
      if (agentMatch && m === 'DELETE') {
        requireAdmin();
        const id = decodeURIComponent(agentMatch[1]);
        const idx = agentsDb.tokens.findIndex((t) => t.id === id);
        if (idx < 0) return send(res, 404, { error: 'That token no longer exists.' });
        agentsDb.tokens.splice(idx, 1);
        return send(res, 200, publicAgents());
      }

      if (m === 'GET' && p === '/api/operations') {
        return send(res, 200, { operations: operations.map(publicOp), sources: { proxmox: {}, docker: {} } });
      }
      const opMatch = p.match(/^\/api\/operations\/([^/]+)$/);
      if (m === 'GET' && opMatch) {
        const op = operations.find((o) => o.id === opMatch[1]);
        if (!op) return send(res, 404, { error: 'Operation not found.' });
        const from = Number(url.searchParams.get('from') || 1);
        return send(res, 200, { ...publicOp(op), events: op.events.filter((e) => e.n >= from) });
      }

      const appMatch = p.match(/^\/api\/servers\/([^/]+)\/apps\/(\d+)(?:\/(.*))?$/);
      if (appMatch) {
        const serverId = decodeURIComponent(appMatch[1]);
        const vmid = Number(appMatch[2]);
        const sub = appMatch[3] || '';
        const importCase = importCases.find((c) => c.vmid === vmid);
        if (sub === 'enroll' && m === 'POST' && importCase && !apps.some((a) => a.server === serverId && a.vmid === vmid)) {
          const model = initialApps().find((a) => !a.listed);
          if (model) apps.push({ ...model, server: serverId, vmid, name: importCase.name, ip: importCase.ip, status: importCase.running ? 'running' : 'stopped' });
        }
        const app = apps.find((a) => a.server === serverId && a.vmid === vmid);
        if (!app && sub !== 'enroll') return send(res, 404, { error: `Container ${vmid} not found on ${serverId}.` });

        if (!sub && m === 'GET') {
          if (user.role !== 'admin') return send(res, 200, { ...app, health: null });
          return send(res, 200, app);
        }
        if (sub === 'history' && m === 'GET') {
          return send(res, 200, makeHistory(url.searchParams.get('range') || 'day', app));
        }
        const isNoImage = Boolean(app && app.listed && !app.image);
        if (sub === 'tags' && m === 'GET') {
          requireAdmin();
          if (isNoImage) return send(res, 409, { error: 'This app was added without an image, so it has no versions.' });
          return send(res, 200, { tags: app.vmid === 9901 ? ['0.21.2', '0.21.1', '0.21.0', '0.20.9'] : [app.tag || 'latest'] });
        }
        if (sub === 'check' && m === 'GET') {
          requireAdmin();
          if (isNoImage) return send(res, 409, { error: 'This app was added without an image, so it cannot be updated.' });
          const tag = url.searchParams.get('tag') || app.update?.tag || app.tag;
          const problems = app.vmid === 304
            ? [
                { code: 'backup_disabled', message: 'Mount point mp0 (/data) has backup=0, so backups skip its data.' },
                { code: 'no_snapshot', message: 'Storage hdd2 raw file for mp0 does not support atomic snapshots.' },
              ]
            : [];
          return send(res, 200, {
            vmid: app.vmid,
            tag,
            digest: app.update?.digest || app.digest,
            update: tag !== app.tag,
            problems,
          });
        }
        if (sub === 'power' && m === 'POST') {
          requireAdmin();
          const body = await readBody(req);
          if (body.action === 'stop' || body.action === 'shutdown') app.status = 'stopped';
          if (body.action === 'start' || body.action === 'reboot') app.status = 'running';
          broadcast('overview', getOverview());
          return send(res, 200, { ok: true });
        }
        if (sub === 'backups' && m === 'GET') {
          requireAdmin();
          if (isNoImage) return send(res, 200, { backups: [] });
          return send(res, 200, { backups: backupsByVmid[vmid] || [] });
        }
        if (sub === 'rollback' && m === 'POST') {
          requireAdmin();
          if (isNoImage) return send(res, 409, { error: 'This app was added without an image, so it cannot be rolled back here.' });
          const body = await readBody(req);
          if (body.confirm !== app.name) return send(res, 409, { error: 'Typed container name does not match.' });
          const op = startSimulatedOp({ id: body.id, kind: 'rollback', server: app.server, vmid: app.vmid, name: app.name, tag: body.volid });
          return send(res, 200, { operation: op.id });
        }
        if (sub === 'delete' && m === 'POST') {
          requireAdmin();
          const body = await readBody(req);
          if (body.confirm !== app.name) return send(res, 400, { error: `Type the name of the app, ${app.name}, to delete it.` });
          if ((body.uid ?? null) !== (app.uid ?? null)) return send(res, 409, { error: 'This number now belongs to another app. Load the page again.' });
          if (app.status === 'running') return send(res, 409, { error: `Turn ${app.name} off before deleting it.` });
          const op = startSimulatedOp({ id: body.id, kind: 'delete', server: app.server, vmid: app.vmid, name: app.name, tag: null });
          return send(res, 200, { operation: op.id });
        }
        if (sub === 'variables' && m === 'GET') {
          requireAdmin();
          if (isNoImage) return send(res, 409, { error: 'This app was added without an image, so its variables cannot be edited here.' });
          return send(res, 200, varsByVmid[vmid] || { revision: 'rev-0', env: {}, image: [] });
        }
        if (sub === 'variables' && m === 'POST') {
          requireAdmin();
          if (isNoImage) return send(res, 409, { error: 'This app was added without an image, so its variables cannot be edited here.' });
          const body = await readBody(req);
          const cur = varsByVmid[vmid] || { revision: 'rev-0', env: {}, image: [] };
          if (body.revision !== cur.revision) return send(res, 409, { error: 'Variables changed on host. Reload and try again.' });
          for (const k of body.remove || []) delete cur.env[k];
          Object.assign(cur.env, body.set || {});
          cur.revision = `rev-${Date.now()}`;
          const op = startSimulatedOp({ id: body.id, kind: 'variables', server: app.server, vmid: app.vmid, name: app.name, tag: app.tag });
          return send(res, 200, { operation: op.id });
        }
        if (sub === 'enroll' && m === 'POST') {
          requireAdmin();
          const body = await readBody(req);
          const keys = Object.keys(body || {}).sort();
          const isManageOnlyPayload = body?.image === null;
          if (isManageOnlyPayload) {
            if (keys.join(',') !== 'backup_storage,health,image' || !body.backup_storage || !body.health) {
              return send(res, 400, { error: 'Manage-only enrollment expects exactly { image: null, backup_storage, health }.' });
            }
            if (app) {
              app.listed = true;
              app.uid = app.uid || `uid-${vmid}-${Date.now().toString(36)}`;
              app.backup_storage = body.backup_storage;
              app.image = null;
              app.tag = null;
              app.digest = null;
              app.update = null;
              app.checkedAt = null;
              app.checkError = null;
              app.health = body.health;
              app.disks = app.disks || [{ key: 'rootfs', path: '/', volume: `local-lvm:vm-${vmid}-disk-0`, used: 42 * MiB, total: 973 * MiB, backup: true }];
            }
            broadcast('overview', getOverview());
            return send(res, 200, app || { vmid, listed: true, image: null, tag: null, digest: null, update: null });
          }
          const isFull = keys.join(',') === 'backup_storage,digest,health,image,stage_storage,tag' && Object.values(body).every(Boolean);
          if (!isFull) {
            return send(res, 400, { error: 'Full enrollment expects exactly image, tag, digest, backup_storage, stage_storage, and health.' });
          }
          if (app) {
            app.listed = true;
            app.uid = app.uid || `uid-${vmid}-${Date.now().toString(36)}`;
            app.backup_storage = body.backup_storage;
            app.image = body.image;
            app.tag = body.tag;
            app.digest = body.digest;
            app.health = body.health;
            app.disks = app.disks || [{ key: 'rootfs', path: '/', volume: `local-lvm:vm-${vmid}-disk-0`, used: 42 * MiB, total: 973 * MiB, backup: true }];
          }
          broadcast('overview', getOverview());
          return send(res, 200, app || { vmid, listed: true });
        }
        if (sub === 'enroll' && m === 'DELETE') {
          requireAdmin();
          if (app) {
            app.listed = false;
            app.uid = null;
            app.backup_storage = null;
            app.image = null;
            app.tag = null;
            app.digest = null;
            app.health = null;
            app.update = null;
            app.checkedAt = null;
            app.checkError = null;
            app.disks = null;
          }
          broadcast('overview', getOverview());
          return send(res, 200, { ok: true });
        }
      }

      return send(res, 404, { error: 'There is nothing here.' });
    }

    if (SERVE_DIST) {
      let file = path.join(DIST, path.normalize(decodeURIComponent(url.pathname)));
      if (!file.startsWith(DIST + path.sep) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
        file = path.join(DIST, 'index.html');
      }
      if (!fs.existsSync(file)) return send(res, 404, { error: 'Build web/dist first.' });
      res.writeHead(200, { ...HEADERS, 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
      return;
    }

    send(res, 404, { error: 'Run Vite on :5173 or pass --serve-dist.' });
  } catch (e) {
    send(res, e.status || 500, { error: e.message || 'Internal fake API error.' });
  }
});

// Zero-dependency RFC 6455 WebSocket handler for GET /api/servers/:server/apps/:vmid/console
function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const match = url.pathname.match(/^\/api\/servers\/([^/]+)\/apps\/(\d+)\/console$/);
  if (!match) return socket.destroy();
  const key = req.headers['sec-websocket-key'];
  if (!key) return socket.destroy();
  const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  const serverId = decodeURIComponent(match[1]);
  const vmid = match[2];
  const app = apps.find((a) => a.server === serverId && String(a.vmid) === vmid);
  const name = app?.name || `ct-${vmid}`;
  const sendText = (obj) => socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj))));
  const sendBin = (str) => socket.write(encodeWsFrame(0x2, Buffer.from(str, 'utf8')));

  sendText({ state: 'ready', message: `Connected to ${name} (${vmid})` });
  sendBin(`Nucleus fake shell — ${name} (CT ${vmid})\r\nroot@${name}:/# `);

  let lineBuf = '';
  let leftover = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    leftover = Buffer.concat([leftover, chunk]);
    while (leftover.length >= 2) {
      const opcode = leftover[0] & 0x0f;
      const masked = (leftover[1] & 0x80) !== 0;
      let len = leftover[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (leftover.length < 4) return;
        len = leftover.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (leftover.length < 10) return;
        len = Number(leftover.readBigUInt64BE(2));
        off = 10;
      }
      const need = off + (masked ? 4 : 0) + len;
      if (leftover.length < need) return;
      let payload = leftover.subarray(off + (masked ? 4 : 0), need);
      if (masked) {
        const mask = leftover.subarray(off, off + 4);
        payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
      }
      leftover = leftover.subarray(need);

      if (opcode === 0x8) {
        socket.end();
        return;
      }
      if (opcode === 0x1) continue; // ignore resize frames
      if (opcode === 0x2) {
        const txt = payload.toString('utf8');
        if (txt === '\r' || txt === '\n') {
          const cmd = lineBuf.trim();
          lineBuf = '';
          sendBin('\r\n');
          if (cmd === 'uname -a') sendBin(`Linux ${name} 6.8.12-pve x86_64 GNU/Linux\r\n`);
          else if (cmd === 'ls') sendBin('app  bin  data  etc  var\r\n');
          else if (cmd === 'exit') { sendText({ state: 'closed', message: 'Session ended.' }); socket.end(); return; }
          else if (cmd) sendBin(`fake-sh: ${cmd}: simulated output\r\n`);
          sendBin(`root@${name}:/# `);
        } else if (txt === '\x7f') {
          if (lineBuf.length) { lineBuf = lineBuf.slice(0, -1); sendBin('\b \b'); }
        } else {
          lineBuf += txt;
          sendBin(txt);
        }
      }
    }
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Fake API listening on http://127.0.0.1:${PORT} (scenario=${SCENARIO}, serveDist=${SERVE_DIST})`);
});
