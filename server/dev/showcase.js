// The pages with a whole lab of practice data: node dev/showcase.js [port] [folder with the built pages]
// Admin: admin / demo-password. There is no server behind it: an update only pretends to be done.
// The other demo, demo.js, runs the real programs against a simulated Proxmox.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeAuth } from '../auth.js';
import { Problem } from '../errors.js';
import { HEADERS } from '../guard.js';
import { makeApp } from '../index.js';
import { leftovers as counted, shape } from '../storage.js';
import { makeStore } from '../store.js';
import { containers, disks, extraOcis, folders, machines, ocis as baseOcis } from './showcase-data.js';

const [port = 8098, web] = process.argv.slice(2);
const STEP = Number(process.env.STEP ?? 1500);
const SERVERS = Number(process.env.SERVERS ?? 1);
const SETUP_MODE = process.env.SETUP === '1';
const LEAVE_CMD = 'sed -i "/oci-console remote/d" "$(readlink -f /root/.ssh/authorized_keys)"; pveum user token remove oci-console@pve console';
const makeServerMeta = (id, ip = machines[id]?.ip || '192.0.2.9', port = 22) => ({
  id,
  name: id,
  url: `https://${ip}:${port === 22 ? 8006 : 8006}`,
  host: ip,
  port,
  certificate: `AB:CD:EF:${id.toUpperCase().padEnd(4, '0').slice(0, 4)}:12:34:56:78`,
  hostKey: `SHA256:practice-${id}-hostkey`,
  connected: true,
  only: null,
});
let pveServers = SETUP_MODE
  ? []
  : (SERVERS >= 2 ? [makeServerMeta('pve1'), makeServerMeta('pve2')] : [makeServerMeta('pve1')]);
const pveIds = () => pveServers.map((s) => s.id);
let ocis = SETUP_MODE ? [] : (SERVERS >= 2 ? [...baseOcis, ...extraOcis] : [...baseOcis]);
const pendingProbes = new Map();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oci-console-showcase-'));
const store = makeStore(path.join(dir, 'data'));
const auth = makeAuth({ store });
const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
const digest = (text) => `sha256:${crypto.createHash('sha256').update(text).digest('hex')}`;
const wave = (n, i) => Math.max(0, n * (1 + 0.35 * Math.sin(i / 4 + n * 50)));
const MB = 1e6;
const started = Date.now();
const NUCLEUS_IMAGE = 'ghcr.io/juniorbarchini-oss/nucleus';
const VERSION_MODE = process.env.VERSION_MODE || 'available'; // available | current | manual | failed
let selfVersion = VERSION_MODE === 'current' ? '1.0.1' : '1.0.0';
let versionCheckedAt = ago(35);
let versionRestartUntil = 0;

function versionPayload() {
  const available = VERSION_MODE !== 'current' && selfVersion === '1.0.0';
  const latest = VERSION_MODE === 'failed' ? null : (available ? '1.0.1' : selfVersion);
  const ready = VERSION_MODE !== 'manual';
  const selfContainer = containers.find((c) => c.self);
  return {
    current: selfVersion,
    enabled: true,
    everyHours: 12,
    latest,
    available,
    notes: available
      ? '## Highlights\n- Faster updates across Docker hosts\n- Show Nucleus release status in Settings\n- Clearer restart recovery when Nucleus updates itself'
      : null,
    url: available ? 'https://github.com/juniorbarchini-oss/nucleus/releases/tag/v1.0.1' : null,
    checkedAt: versionCheckedAt,
    error: VERSION_MODE === 'failed' ? 'GitHub does not answer. Check the connection to the internet.' : null,
    self: selfContainer
      ? {
          host: selfContainer.host,
          name: selfContainer.name,
          image: ready ? NUCLEUS_IMAGE : selfContainer.image,
          tag: ready ? selfVersion : selfContainer.tag,
          ready,
        }
      : null,
    programs: Object.fromEntries(pveIds().map((id) => [
      id,
      VERSION_MODE === 'failed'
        ? { version: '0.9.8', state: 'failed', error: 'The program could not be updated.' }
        : { version: selfVersion, state: 'current', error: null },
    ])),
  };
}

// What each thing looks like now.
const newer = (tag, seed) => (tag ? { tag, digest: digest(seed + tag), blocked: [] } : null);
const busyWith = (match) => operations.find((o) => !o.outcome && match(o)) ?? null;
const brief = (op) => op && { id: op.id, kind: op.kind, step: op.step, outcome: op.outcome };
const appOf = (a) => ({
  kind: 'oci', server: a.server, vmid: a.vmid, uid: `uid-${a.server}-${a.vmid}`, name: a.name, status: a.status ?? 'running', listed: true, allowed: true, ip: a.ip, url: a.port ? `http://${a.ip}:${a.port}/` : null,
  image: a.image, tag: a.tag, digest: digest(a.server + a.name + a.tag), memory: { used: a.memory * MB, total: a.most * MB }, cpu: a.status === 'stopped' ? 0 : wave(a.cpu, Date.now() / 9000), cores: 1,
  net: { in: a.cpu * 90000, out: a.cpu * 41000 }, uptime: a.status === 'stopped' ? 0 : 864000, spark: Array.from({ length: 48 }, (_, i) => (a.status === 'stopped' ? null : wave(a.cpu, i))),
  disks: [{ key: 'rootfs', path: '/', volume: `${a.system[0]}:vm-${a.vmid}-disk-0`, used: a.system[1] * MB, total: 1.5e9, backup: true }, ...(a.data ? [{ key: 'mp0', path: a.data[2], volume: `${a.data[0]}:vm-${a.vmid}-disk-1`, used: a.data[1] * MB, total: a.data[1] * MB * 3, backup: true }] : [])],
  update: a.update ? { tag: a.update, digest: digest(a.server + a.name + a.update) } : null, checkedAt: ago(95), checkError: null, lastBackup: ago(620), operation: brief(busyWith((o) => o.server === a.server && o.vmid === a.vmid)),
});
const isReadySelf = (c) => Boolean(c.self && VERSION_MODE !== 'manual');
const effectiveImage = (c) => (isReadySelf(c) ? NUCLEUS_IMAGE : c.image);
const effectiveTag = (c) => (isReadySelf(c) ? selfVersion : c.tag);
const effectiveUpdate = (c) => (isReadySelf(c) ? (VERSION_MODE !== 'current' && selfVersion === '1.0.0' ? '1.0.1' : null) : c.update);
const dockerOf = (c) => {
  const image = effectiveImage(c);
  const tag = effectiveTag(c);
  const update = effectiveUpdate(c);
  return {
    kind: 'docker', host: c.host, name: c.name, project: c.project ?? null, service: c.project ? c.name.split('_').at(-1) : null, status: c.status ?? 'running', health: c.health ?? null,
    image, tag, digest: digest(c.name + tag), ports: c.port ? [{ public: c.port, private: c.port }] : [], memory: { used: c.memory * MB, total: machines[c.host].memory[1] * MB }, cpu: wave(c.cpu, Date.now() / 9000),
    uptime: null, self: !!c.self, checkedAt: c.local && !isReadySelf(c) ? null : ago(95), checkError: null,
    update: update ? { ...newer(update, c.name), blocked: c.blocked ? [{ code: 'by-hand', message: c.blocked }] : [] } : null,
    operation: brief(busyWith((o) => o.app?.host === c.host && o.containers.includes(c.name))),
  };
};
const hostNames = [...new Set(containers.map((c) => c.host))];
const machine = (name) => {
  const m = machines[name];
  return { os: m.os, uptime: m.days * 86400, cores: m.cores, load: [m.cpu * m.cores, m.cpu * m.cores * 0.9, m.cpu * m.cores * 0.8], cpu: wave(m.cpu, Date.now() / 7000), memory: { used: m.memory[0] * MB, total: m.memory[1] * MB },
    storages: disks[name].map((d) => ({ name: d.names[0], used: d.used, total: d.total })) };
};
function overview() {
  const at = new Date().toISOString();
  const servers = pveServers.map((s) => {
    const m = machine(s.id);
    return {
      id: s.id,
      name: s.name,
      version: '9.3.1',
      uptime: m.uptime,
      host: { cpu: m.cpu, cores: m.cores, load: m.load, memory: m.memory, storages: disks[s.id].map((d) => ({ name: d.names[0], type: 'lvmthin', used: d.used, total: d.total })) },
    };
  });
  return {
    servers, at,
    apps: ocis.map(appOf), docker: containers.map(dockerOf), queue: queue.map(({ op, ...q }) => q),
    sources: {
      proxmox: Object.fromEntries(pveIds().map((id) => [id, { proxmox: { asOf: at, error: null, late: false }, host: { asOf: at, error: null, late: false } }])),
      docker: Object.fromEntries(hostNames.map((h) => [h, { asOf: at, error: null, late: false, machine: machine(h), machineAt: at }])),
    },
  };
}

// Where the space goes.
const DAY = { pve1: 40, pve2: 22, media: 130, edge: 75, services: 12 };
const measuring = new Set();
function partsOf(name) {
  if (pveIds().includes(name)) {
    return ocis.filter((a) => a.server === name).flatMap((a) => [['system', 'rootfs', '/', a.system], ...(a.data ? [['data', 'mp0', a.data[2], a.data]] : [])].map(([kind, key, where, [disk, size]], i) => ({
      kind, vmid: a.vmid, key, path: where, volume: `${disk}:vm-${a.vmid}-disk-${i}`, disk: disks[name].find((d) => d.names.includes(disk)).id, bytes: size * MB })));
  }
  const here = containers.filter((c) => c.host === name);
  const disk = disks[name][0].id;
  const part = (kind, bytes, users, source = null) => ({ kind, type: null, source, disk, bytes: bytes * MB, users });
  return [
    ...here.map((c) => part('image', c.size, [c.name], `${c.image}:${c.tag}`)), ...here.map((c) => part('layer', c.layer ?? 0.05, [c.name])),
    part('layers', machines[name].layers, []), part('unused', machines[name].unused, []),
    ...folders.filter((f) => f.host === name).map((f) => ({ kind: 'data', type: !f.source.startsWith('/') ? 'volume' : 'bind', source: f.source, disk: f.disk, bytes: f.size === null ? null : f.size * MB, users: f.users, network: f.disk === null })),
  ];
}
const storage = () => ({ servers: [...pveIds(), ...hostNames].map((name) => {
  const isPve = pveIds().includes(name);
  return {
    id: isPve ? `proxmox/${name}` : `docker/${name}`, kind: isPve ? 'proxmox' : 'docker', name, at: ago(DAY[name] ?? 5), measuring: measuring.has(name), error: null, unused: isPve ? null : counted(leftovers(name)), ...shape({ disks: disks[name], parts: partsOf(name) }),
  };
}) });

// What nothing uses any more.
const left = {};
const days = (n) => Math.floor(Date.now() / 1000) - n * 86400;
function leftovers(name) {
  const image = (id, tags, size, own, age, more = {}) => ({ id: digest(id), tags, names: [], size: size * MB, own: own * MB, created: days(age), keeps: [], revision: 'c'.repeat(64), ...more });
  const thing = (bytes, files, age, inside) => ({ bytes: bytes * MB, files, newest: days(age), inside, revision: 'a'.repeat(64) });
  left[name] ??= name === 'media' ? {
    images: [
      image('immich', ['oci-console/immich_server:aaaaaaaaaa'], 1900, 1400, 40, { keeps: [{ operation: 'aaaaaaaaaa', app: 'immich_server', saved: 1100 * MB, also: ['oci-console/immich_machine_learning:aaaaaaaaaa'] }] }),
      image('old', ['lscr.io/linuxserver/radarr:rollback'], 210, 95, 60), image('none', [], 480, 320, 75, { names: ['ghcr.io/example/photos'] }), image('busy', ['docker.io/library/busybox:1.36'], 4, 4, 200)],
    volumes: [
      { name: 'd0e36a86723bcb7206e5ce8ac40b204985350e8f9d9a8534640058b2f9880c66', anonymous: true, project: null, created: ago(28 * 1440), watchers: [], ...thing(12, 34, 28, ['cache', 'config.json']) },
      { name: 'photos_old', anonymous: false, project: 'photos', created: ago(300 * 1440), watchers: [], ...thing(5200, 8123, 90, ['2024', '2025', 'albums', 'thumbs']) }],
  } : { images: [image(`one-${name}`, ['docker.io/portainer/agent:2.21.0'], 160, 160, 50)], volumes: [] };
  return left[name];
}

// Pretended operations.
const watchers = new Set();
const liveSockets = new Set();
const publish = (type, data) => watchers.forEach((say) => say(type, data));
const STEPS = {
  update: 'check image stage stop backup snapshot sync configure start health commit cleanup', rollback: 'check stage stop backup snapshot sync configure start health commit cleanup',
  variables: 'check stop backup snapshot configure start health commit cleanup', create: 'check image create variables start health publish cleanup', delete: 'check backup destroy cleanup',
  'docker-update': 'checking pulling stopping saving saved writing starting testing tidying', 'docker-rollback': 'checking pulling stopping saving saved writing restoring starting testing tidying',
};
const GOOD = { update: 'updated', rollback: 'restored', variables: 'changed', create: 'created', delete: 'deleted', 'docker-update': 'updated', 'docker-rollback': 'restored' };
const operations = [];
const queue = [];
const shownOp = ({ events, ...op }) => op;
function past(kind, minutes, target, tag, more = {}) {
  const steps = STEPS[kind].split(' ');
  const outcome = more.outcome ?? GOOD[kind];
  const events = [...steps.map((s, i) => ({ n: i + 1, t: ago(minutes - i * 0.1), step: s, kind: 'step', text: s })), { n: steps.length + 1, t: ago(minutes - 1), step: steps.at(-1), kind: 'end', text: more.detail ?? 'Everything is running.' }];
  operations.push({ id: crypto.randomBytes(5).toString('hex'), kind, server: target.app ? undefined : (target.server ?? 'pve1'), vmid: null, app: null, ...target, tag, created: ago(minutes), step: steps.at(-1), outcome, detail: 'Everything is running.', resolved: false, from: null, containers: target.app ? [target.name] : undefined, ...more, events });
}
const D1 = 1440;
past('docker-update', 190, { name: 'tandem', app: { host: 'edge', name: 'tandem' } }, '0.49.2', { from: '0.49.1' });
past('update', 230, { name: 'tandem', server: 'pve1', vmid: 131 }, '0.49.2');
if (SERVERS >= 2) past('update', 310, { name: 'paperless', server: 'pve2', vmid: 202 }, '2.14.0');
past('docker-update', 2 * D1, { name: 'librenms', app: { host: 'services', name: 'librenms' } }, '26.12.2', { from: '26.12.1', containers: ['librenms', 'librenms_db'] });
past('docker-update', 3 * D1, { name: 'prowlarr', app: { host: 'media', name: 'prowlarr' } }, '1.33.0', { from: '1.32.2', outcome: 'rolled-back', detail: 'The new version did not stay up, so the previous one is back with its data.' });
past('variables', 5 * D1, { name: 'router-acs', server: 'pve1', vmid: 304 }, null);
past('update', 8 * D1, { name: 'vaultwarden', server: 'pve1', vmid: 202 }, '1.38.0');
operations.sort((a, b) => b.created.localeCompare(a.created));

function run(kind, id, target, tag, done = () => {}) {
  const known = operations.find((o) => o.id === id);
  if (known) return { operation: known.id };
  const steps = STEPS[kind].split(' ');
  const op = { id, kind, server: target.app ? undefined : (target.server ?? null), vmid: null, app: null, ...target, tag: tag ?? null, created: new Date().toISOString(), step: null, outcome: null, detail: '', resolved: false, events: [] };
  operations.unshift(op);
  const tell = (event) => {
    op.events.push({ n: op.events.length + 1, t: new Date().toISOString(), step: op.step, ...event });
    publish('log', { operation: id, event: op.events.at(-1) });
    publish('operation', shownOp(op));
  };
  let at = 0;
  const next = () => {
    if (at < steps.length) {
      op.step = steps[at++];
      tell({ kind: 'step', text: op.step });
      if (['image', 'pulling', 'sync', 'saving'].includes(op.step)) tell({ kind: 'line', text: 'Practice data: nothing is being copied.' });
      setTimeout(next, STEP);
      return;
    }
    Object.assign(op, { outcome: GOOD[kind], detail: 'Everything is running.' });
    done(op);
    tell({ kind: 'end', text: op.detail });
    publish('overview', overview());
    pull();
  };
  setTimeout(next, STEP / 3);
  return { operation: id };
}
const mineOci = (server, vmid) => ocis.find((a) => a.server === server && a.vmid === Number(vmid)) ?? (() => { throw new Problem(404, 'There is no such app.'); })();
const mineDocker = ({ host, name }) => containers.find((c) => c.host === host && c.name === name) ?? (() => { throw new Problem(404, 'Docker does not have it any more.'); })();
const updateOci = (id, a, tag) => run('update', id, { name: a.name, server: a.server, vmid: a.vmid }, tag, () => { a.tag = tag; if (a.update === tag) a.update = null; });
function pull() {
  for (const s of pveIds()) {
    const running = queue.find((one) => one.server === s && one.state === 'running');
    if (running) {
      const op = operations.find((o) => o.id === running.id);
      if (!op?.outcome) continue;
      running.state = op.outcome;
    }
    const next = queue.find((one) => one.server === s && one.state === 'waiting');
    if (!next) continue;
    next.state = 'running';
    updateOci(next.id, mineOci(next.server, next.vmid), next.tag);
  }
}
const together = (c) => containers.filter((o) => o.host === c.host && o.project === c.project && (o === c || (c.project === 'immich' && ['immich_server', 'immich_machine_learning'].includes(o.name) && ['immich_server', 'immich_machine_learning'].includes(c.name))));
const helpers = (c) => containers.filter((o) => o.host === c.host && c.project && o.project === c.project && o.database && !together(c).includes(o));
function reviewOf(c, tag, save) {
  const ref = (one, t) => `${effectiveImage(one)}:${t}`;
  const row = (one) => ({ project: one.project, service: one.name, container: one.name, id: digest(one.name).slice(7), ref: ref(one, effectiveTag(one)), image_id: digest(one.name + effectiveTag(one)), restart: 'unless-stopped' });
  const all = [...together(c), ...helpers(c)].map((o) => o.name);
  const mine = folders.filter((f) => f.host === c.host && f.users.some((u) => all.includes(u)));
  const saved = mine.filter((f) => f.size !== null && f.size < 5000 && f.users.every((u) => all.includes(u)));
  return {
    host: c.host, name: c.name, revision: digest(c.name + tag).slice(7), services: together(c).map((o) => ({ ...row(o), to: ref(o, tag) })), helpers: helpers(c).map((o) => ({ ...row(o), database: o.database })),
    from: { ref: ref(c, effectiveTag(c)), tag: effectiveTag(c), digest: digest(c.name + effectiveTag(c)) }, to: { ref: ref(c, tag), tag, digest: digest(c.name + tag) },
    saved: saved.map((f) => ({ source: f.source, target: '/data', bytes: f.size * MB })), outside: mine.filter((f) => !saved.includes(f)).map((f) => ({ source: f.source, target: '/media', reason: f.size === null ? 'network' : f.size >= 5000 ? 'large' : 'shared' })),
    changed: [], needs: 2.2e9, free: disks[c.host][0].total - disks[c.host][0].used, ports: c.port ? [c.port] : [], problems: c.blocked && !save ? [{ code: 'by-hand', message: c.blocked }] : [], ...(save ? { save, data_from: ago(190) } : {}),
  };
}

let app;
const extend = ({ route }) => {
  route('GET', '/api/version', 'viewer', versionPayload);
  route('POST', '/api/version/check', 'admin', async () => {
    await new Promise((done) => setTimeout(done, 1200));
    versionCheckedAt = new Date().toISOString();
    return versionPayload();
  });
  route('GET', '/api/overview', 'viewer', overview);
  route('GET', '/api/storage', 'viewer', storage);
  route('POST', '/api/storage/measure', 'admin', ({ body }) => {
    const ids = pveIds();
    const names = [...ids, ...hostNames].filter((n) => !body.server || (ids.includes(n) && body.server === `proxmox/${n}`) || body.server === `docker/${n}`);
    for (const n of names) { measuring.add(n); setTimeout(() => { measuring.delete(n); DAY[n] = 0; }, 6000); }
    return { measuring: names.map((n) => (ids.includes(n) ? `proxmox/${n}` : `docker/${n}`)) };
  });
  route('GET', '/api/docker/hosts/:host/unused', 'admin', ({ params }) => ({ at: new Date().toISOString(), place: `demo-${params.host}`, ...leftovers(params.host) }));
  route('POST', '/api/docker/hosts/:host/unused/remove', 'admin', async ({ params, body }) => {
    const mine = leftovers(params.host);
    const key = { images: 'id', volumes: 'name' }[body.kind];
    const chosen = body.items.map((i) => i[key]);
    const stays = chosen.filter((id) => id === digest('busy'));
    await new Promise((done) => setTimeout(done, 1500));
    mine[body.kind] = mine[body.kind].filter((row) => !chosen.includes(row[key]) || stays.includes(row[key]));
    return { removed: chosen.filter((id) => !stays.includes(id)), failed: stays.map((id) => ({ id, error: 'It is used now, or it is not there any more.' })) };
  });
  route('GET', '/api/usage', 'viewer', () => ({ sources: [], groups: [...ocis.filter((a) => a.status !== 'stopped').map((a) => ({ name: a.name, kind: 'oci', where: a.server, memory: a.memory * MB, single: false, parts: [] })),
    ...Object.values(Object.groupBy(containers, (c) => `${c.host}/${c.project ?? c.name}`)).map((list) => ({ name: list[0].project ?? list[0].name, kind: 'docker', where: list[0].host, memory: list.reduce((s, c) => s + c.memory, 0) * MB, single: list.length === 1, parts: list.map((c) => ({ name: c.name, memory: c.memory * MB })) }))].sort((a, b) => b.memory - a.memory) }));
  route('GET', '/api/servers', 'admin', () => pveServers.map((s) => ({ ...s })));
  route('POST', '/api/servers/probe', 'admin', async ({ body }) => {
    await new Promise((done) => setTimeout(done, 300));
    let url = String(body.url || '').trim();
    let parsed;
    try { parsed = new URL(url); } catch { throw new Problem(400, 'Enter a valid https:// address.'); }
    if (parsed.protocol !== 'https:') throw new Problem(400, 'The Proxmox address must start with https://.');
    const port = Number(body.port ?? 22);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Problem(400, 'The SSH port is not valid.');
    const host = parsed.hostname;
    const publicKey = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${crypto.randomBytes(18).toString('base64').replace(/[^A-Za-z0-9]/g, 'A').slice(0, 42)} oci-console-setup`;
    const hostKey = `SHA256:practice-${host.replace(/[^a-z0-9]/gi, '-')}-hostkey`;
    const fingerprint = `AB:4C:91:7E:22:0F:14:98:C3:44:72:10:AA:BC:${crypto.randomBytes(2).toString('hex').toUpperCase()}:3A`;
    pendingProbes.set(publicKey, { host, port, hostKey, tries: 0 });
    return {
      url: parsed.origin,
      host,
      port,
      certificate: { fingerprint, name: `${host}.lab.example`, until: new Date(Date.now() + 365 * D1 * 60000).toISOString() },
      hostKey,
      publicKey,
      command: `install -d -m 700 /root/.ssh && printf '\\n%s\\n' '${publicKey}' >> "$(readlink -f /root/.ssh/authorized_keys)"`,
    };
  });
  route('POST', '/api/servers', 'admin', async ({ body }) => {
    await new Promise((done) => setTimeout(done, 500));
    const offered = pendingProbes.get(body.publicKey);
    if (!offered || body.url?.includes('192.0.2.98')) {
      throw new Problem(400, 'That key is not valid any more. Start again with the address.');
    }
    offered.tries += 1;
    if (offered.host === '192.0.2.99' && offered.tries === 1) {
      throw new Problem(409, 'The command has not been run on that server yet.');
    }
    const existing = body.id ? pveServers.find((s) => s.id === body.id) : null;
    if (body.id && !existing) throw new Problem(404, 'There is no such server.');
    const host = new URL(body.url).hostname;
    let id = existing?.id;
    if (!id) {
      let n = 1;
      while (pveServers.some((s) => s.id === `pve${n}`)) n += 1;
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
    if (existing) {
      Object.assign(existing, next);
    } else {
      pveServers.push(next);
      machines[id] ??= { os: 'Proxmox VE 9.3.1', ip: host, cores: 4, cpu: 0.08, memory: [8200, 32000], days: 7 };
      disks[id] ??= [{ id: 'sda', names: ['local', 'local-lvm'], drives: [{ name: 'sda', model: 'SSD 500G', size: 500e9, ssd: true }], total: 500e9, used: 62e9 }];
      DAY[id] ??= 3;
    }
    pendingProbes.delete(body.publicKey);
    publish('overview', overview());
    return { ok: true, id: next.id, name: next.name, warnings: [] };
  });
  route('DELETE', '/api/servers/:server', 'admin', async ({ params }) => {
    await new Promise((done) => setTimeout(done, 400));
    const idx = pveServers.findIndex((s) => s.id === params.server);
    if (idx < 0) throw new Problem(404, 'There is no such server.');
    if (queue.some((q) => q.server === params.server && ['running', 'waiting'].includes(q.state))) {
      throw new Problem(409, `An operation is running or waiting on ${pveServers[idx].name}. Try again when it ends.`);
    }
    const removed = pveServers[idx];
    pveServers.splice(idx, 1);
    ocis = ocis.filter((a) => a.server !== removed.id);
    // Practice case: removing pve2 (or a disconnected server) simulates an unreachable host and returns the manual cleanup command.
    const needsManual = removed.id === 'pve2' || !removed.connected;
    publish('overview', overview());
    return { ok: true, command: needsManual ? LEAVE_CMD : null };
  });
  route('GET', '/api/docker/hosts', 'admin', () => hostNames.map((name) => ({ name, address: machines[name].ip, port: 22, hostKey: 'SHA256:practice', from: '192.0.2.6', connected: true, error: null })));
  route('GET', '/api/operations', 'viewer', () => ({ operations: operations.map(shownOp), sources: { proxmox: {}, docker: {} } }));
  route('GET', '/api/operations/:id', 'viewer', ({ params }) => operations.find((o) => o.id === params.id) ?? (() => { throw new Problem(404, 'There is no such operation.'); })());
  route('POST', '/api/versions/check', 'admin', async () => { await new Promise((done) => setTimeout(done, 2500)); return { checked: [] }; });
  route('GET', '/api/servers/:server/candidates', 'admin', () => ({ candidates: [] }));
  route('GET', '/api/images', 'admin', () => ({ images: [] }));
  route('GET', '/api/servers/:server/options', 'admin', ({ params }) => ({ storages: [{ name: params.server === 'pve2' ? 'nvme1' : 'hdd2', type: 'lvmthin', free: 1.9e12, apps: true, backups: false }, { name: 'pbs', type: 'pbs', free: 9e11, apps: false, backups: true }], bridges: ['vmbr0'], nextVmid: params.server === 'pve2' ? 411 : 203, gateway: '192.0.2.1', prefix: 24 }));
  route('GET', '/api/servers/:server/apps/:vmid', 'viewer', ({ params }) => { const a = mineOci(params.server, params.vmid); return { ...appOf(a), mac: 'BC:24:11:00:00:01', bridge: 'vmbr0', gateway: '192.0.2.1', health: { type: 'http', url: `http://${a.ip}:${a.port ?? 80}/` }, ephemeral: [], backup_storage: 'pbs' }; });
  route('GET', '/api/servers/:server/apps/:vmid/history', 'viewer', ({ params, url }) => { const a = mineOci(params.server, params.vmid); return { range: url.searchParams.get('range') || 'day', points: Array.from({ length: 70 }, (_, i) => ({ t: ago((70 - i) * 20), cpu: wave(a.cpu, i), memory: wave(a.memory * MB, i / 6), netIn: 900 * (i % 7), netOut: 300 * (i % 5), disk: a.system[1] * MB })) }; });
  route('GET', '/api/servers/:server/apps/:vmid/tags', 'admin', ({ params }) => { const a = mineOci(params.server, params.vmid); return { tags: [a.update, a.tag].filter(Boolean) }; });
  route('GET', '/api/servers/:server/apps/:vmid/check', 'admin', async ({ params, url }) => { await new Promise((done) => setTimeout(done, 1800)); const a = mineOci(params.server, params.vmid); const tag = url.searchParams.get('tag'); return { vmid: a.vmid, tag, digest: digest(a.server + a.name + tag), update: tag !== a.tag, problems: [] }; });
  route('GET', '/api/servers/:server/apps/:vmid/backups', 'admin', ({ params }) => { const a = mineOci(params.server, params.vmid); return { backups: [1, 2, 3].map((n) => ({ volid: `pbs:backup/ct/${params.vmid}/${ago(n * D1)}`, time: ago(n * D1), tag: a.tag, digest: digest('b' + n) })) }; });
  route('GET', '/api/servers/:server/apps/:vmid/variables', 'admin', () => ({ revision: 'r1', env: { TZ: 'Europe/Paris', PORT: '8080' }, image: ['PORT'] }));
  route('POST', '/api/servers/:server/apps/:vmid/power', 'admin', ({ params, body }) => { mineOci(params.server, params.vmid).status = ['stop', 'shutdown'].includes(body.action) ? 'stopped' : 'running'; publish('overview', overview()); return { ok: true }; });
  route('POST', '/api/servers/:server/apps/:vmid/variables', 'admin', ({ params, body }) => { const a = mineOci(params.server, params.vmid); return run('variables', body.id, { name: a.name, server: a.server, vmid: a.vmid }); });
  route('POST', '/api/servers/:server/apps/:vmid/rollback', 'admin', ({ params, body }) => { const a = mineOci(params.server, params.vmid); return run('rollback', body.id, { name: a.name, server: a.server, vmid: a.vmid }); });
  route('POST', '/api/queue', 'admin', ({ body }) => { for (const i of body.items ?? []) { const a = mineOci(i.server, i.vmid); queue.push({ id: i.id, server: a.server, vmid: a.vmid, name: a.name, tag: i.tag, state: 'waiting' }); } pull(); return { queue, operations: (body.items ?? []).map((i) => i.id) }; });
  route('DELETE', '/api/queue/:id', 'admin', ({ params }) => { const i = queue.findIndex((q) => q.id === params.id && q.state === 'waiting'); if (i >= 0) queue.splice(i, 1); return { queue }; });
  route('GET', '/api/docker/:host/:name', 'viewer', ({ params }) => { const c = mineDocker(params); return { ...dockerOf(c), uptime: Math.round((Date.now() - started) / 1000) + 500000, asOf: new Date().toISOString(), networks: [{ name: `${c.project ?? 'bridge'}_default`, ip: '172.18.0.4' }], mounts: folders.filter((f) => f.host === c.host && f.users.includes(c.name)).map((f) => ({ type: !f.source.startsWith('/') ? 'volume' : 'bind', source: f.source, target: f.at ?? '/data', readOnly: false })) }; });
  route('GET', '/api/docker/:host/:name/logs', 'admin', () => ({ lines: Array.from({ length: 25 }, (_, i) => ({ t: ago(25 - i), stream: 'stdout', text: `Practice line ${i + 1}` })) }));
  route('GET', '/api/docker/:host/:name/tags', 'admin', async ({ params }) => { await new Promise((done) => setTimeout(done, 1500)); const c = mineDocker(params); return { tags: [effectiveUpdate(c), effectiveTag(c)].filter(Boolean) }; });
  route('GET', '/api/docker/:host/:name/review', 'admin', async ({ params, url }) => { await new Promise((done) => setTimeout(done, 1800)); const c = mineDocker(params); const save = url.searchParams.get('save'); return reviewOf(c, save ? effectiveTag(c) : url.searchParams.get('tag'), save); });
  route('GET', '/api/docker/:host/:name/saves', 'admin', () => ({ saves: [], kept: [] }));
  route('POST', '/api/docker/:host/:name/update', 'admin', ({ params, body }) => {
    const c = mineDocker(params);
    const all = together(c);
    if (isReadySelf(c)) {
      const fromTag = selfVersion;
      setTimeout(() => {
        versionRestartUntil = Date.now() + 8000;
        for (const res of liveSockets) {
          try { res.destroy(); } catch {}
        }
        liveSockets.clear();
      }, 1200);
      return run('docker-update', body.id, { name: c.name, app: { host: c.host, name: c.name }, from: fromTag, containers: [...all, ...helpers(c)].map((o) => o.name) }, body.tag, () => {
        selfVersion = body.tag;
        versionCheckedAt = new Date().toISOString();
      });
    }
    return run('docker-update', body.id, { name: c.name, app: { host: c.host, name: c.name }, from: c.tag, containers: [...all, ...helpers(c)].map((o) => o.name) }, body.tag, () => all.forEach((o) => { o.tag = body.tag; o.update = null; }));
  });
  route('POST', '/api/docker/:host/:name/power', 'admin', ({ params, body }) => { mineDocker(params).status = body.action === 'stop' ? 'stopped' : 'running'; publish('overview', overview()); return { ok: true }; });
  route('GET', '/api/live', 'viewer', ({ res }) => {
    res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    const say = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    watchers.add(say);
    liveSockets.add(res);
    say('overview', overview());
    res.on('close', () => {
      watchers.delete(say);
      liveSockets.delete(res);
    });
  });
};

app = makeApp({ store, auth, ...(web ? { web: path.resolve(web) } : {}), log: () => {}, extend, servers: () => pveServers.map((s) => ({ id: s.id, name: s.name, connected: s.connected })), docker: () => hostNames.length });
// Simulate a brief outage during a practice self-update so the restart flow can be tested end-to-end.
const baseListeners = app.server.listeners('request');
app.server.removeAllListeners('request');
app.server.on('request', (req, res) => {
  if (Date.now() < versionRestartUntil && req.url?.startsWith('/api/')) {
    res.writeHead(503, { ...HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: 'Nucleus is restarting.' }));
    return;
  }
  for (const fn of baseListeners) fn.call(app.server, req, res);
});
if (!SETUP_MODE) await auth.setup({ headers: {}, socket: {} }, { setHeader() {} }, { name: 'admin', password: 'demo-password' });
setInterval(() => publish('overview', overview()), 5000).unref();
app.server.listen(Number(port), '127.0.0.1', () => console.log(`Practice data on http://127.0.0.1:${port} (${SETUP_MODE ? 'setup mode' : 'admin / demo-password'})`));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { app.close(); fs.rmSync(dir, { recursive: true, force: true }); process.exit(0); });
