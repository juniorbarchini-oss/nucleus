import test from 'node:test';
import assert from 'node:assert/strict';
import { makeApps } from '../apps.js';
import { Problem } from '../errors.js';

const GiB = 1024 ** 3;
const config = (over = {}) => ({ description: '', net0: 'name=eth0,bridge=vmbr0,gw=192.0.2.1,hwaddr=BC:24:11:00:00:01,ip=192.0.2.240/24,type=veth', env: 'SECRET=hunter22', ...over });

function world() {
  const w = { now: Date.parse('2026-12-23T22:00:00Z'), pveDown: false, hostDown: false, asked: [] };
  w.answers = {
    '/version': { version: '9.3.1' },
    '/nodes/localhost/status': { cpu: 0.14, cpuinfo: { cpus: 8 }, loadavg: ['0.78', '0.64', '0.59'], memory: { used: 30 * GiB, total: 62 * GiB }, uptime: 100 },
    '/nodes/localhost/storage': [{ storage: 'hdd2', type: 'lvmthin', active: 1, used: 1, total: 10, avail: 9, content: 'rootdir,images' }, { storage: 'pbs', type: 'pbs', active: 1, used: 2, total: 10, avail: 8, content: 'backup' }, { storage: 'off', active: 0 }],
    '/nodes/localhost/lxc': [
      { vmid: 9901, name: 'lab', status: 'running', mem: 9, maxmem: 256, cpu: 0.003, cpus: 1, uptime: 528, netin: 1000, netout: 100, tags: 'oci' },
      { vmid: '202', name: 'vault', status: 'stopped', mem: 0, maxmem: 64, cpu: 0, cpus: 1, uptime: 0, netin: 0, netout: 0, tags: 'web;oci' },
      { vmid: 300, name: 'plain', status: 'running', tags: 'web' },
      { vmid: 101, name: 'ocic-abcdefghij', status: 'stopped', tags: 'oci' }],
    '/nodes/localhost/lxc/9901/config': config(),
    '/nodes/localhost/lxc/202/config': config({ net0: 'name=eth0,bridge=vmbr0,ip=dhcp' }),
    '/nodes/localhost/lxc/101/config': config({ description: 'oci-console abcdefghij\n' }),
    '/nodes/localhost/lxc/9901/rrddata': Array.from({ length: 96 }, (_, i) => (i < 48 ? { time: i } : { time: i, cpu: 0.5, mem: 7, maxmem: 256, netin: 1, netout: 2, disk: 3 })),
    '/nodes/localhost/lxc/202/rrddata': [],
  };
  w.host = {
    apps: { apps: [{ vmid: 9901, name: 'lab', image: 'docker.io/x/lab', running: true, tag: '1.0', digest: 'sha256:a', operation: null, health: { type: 'http', url: 'http://192.0.2.240:8090/login' }, ephemeral: [] }] },
    disks: { disks: { 9901: [{ key: 'rootfs', path: '/', volume: 'hdd2:x', used: 1, total: 2, backup: true }] } },
    latest: { latest: { 9901: '2026-12-23T21:47:47Z' } },
    candidates: { candidates: [{ vmid: 202, name: 'vault', ip: null, data_paths: [], allowed: false }] },
  };
  const held = [];
  w.free = () => { w.hang = null; for (const go of held.splice(0)) go(); };
  const wait = (what) => (w.hang?.has(what) ? new Promise((go) => held.push(go)) : null);
  const pve = { get: async (path) => { w.asked.push(path); await wait(path); if (w.pveDown) throw new Problem(503, 'Proxmox does not answer.'); if (!(path in w.answers)) throw new Problem(502, `no ${path}`); return structuredClone(w.answers[path]); } };
  const link = { ask: async (verb) => { w.asked.push(verb); await wait(verb); if (w.refuse?.[verb]) throw new Problem(409, w.refuse[verb]); if (w.hostDown) throw new Problem(503, 'The host does not answer.'); return structuredClone(w.host[verb]); } };
  const versions = { get: () => ({ update: { tag: '1.1', digest: 'sha256:b' }, checkedAt: null, checkError: null }) };
  w.apps = makeApps({ connection: { pve: () => pve, link: () => link, name: () => 'pve1' }, versions, id: 'pve1', now: () => w.now, patience: 100 });
  w.later = (ms) => { w.now += ms; };
  return w;
}
const find = (o, vmid) => o.apps.find((a) => a.vmid === vmid);

test('joins Proxmox, the host program and versions by vmid', async () => {
  const w = world();
  const o = await w.apps.overview();
  assert.deepEqual(o.apps.map((a) => a.vmid), [202, 9901]);
  const { spark, ...lab } = find(o, 9901);
  assert.deepEqual(lab, {
    kind: 'oci', server: 'pve1', vmid: 9901, uid: null, name: 'lab', status: 'running', listed: true, allowed: true, ip: '192.0.2.240', url: 'http://192.0.2.240:8090/',
    image: 'docker.io/x/lab', tag: '1.0', digest: 'sha256:a', memory: { used: 9, total: 256 }, cpu: 0.003, cores: 1, net: null, uptime: 528,
    disks: [{ key: 'rootfs', path: '/', volume: 'hdd2:x', used: 1, total: 2, backup: true }],
    update: { tag: '1.1', digest: 'sha256:b' }, checkedAt: null, checkError: null, lastBackup: '2026-12-23T21:47:47Z', operation: null,
  });
  assert.equal(spark.length, 48);
  assert.deepEqual([spark[0], spark[47]], [null, 0.5]);
  assert.deepEqual(o.server, { name: 'pve1', version: '9.3.1', uptime: 100 });
  assert.deepEqual(o.host, { cpu: 0.14, cores: 8, load: [0.78, 0.64, 0.59], memory: { used: 30 * GiB, total: 62 * GiB }, storages: [{ name: 'hdd2', type: 'lvmthin', used: 1, total: 10 }, { name: 'pbs', type: 'pbs', used: 2, total: 10 }] });
});

test('an app tagged oci but not listed is offered for adoption', async () => {
  const vault = find(await world().apps.overview(), 202);
  assert.deepEqual([vault.listed, vault.allowed, vault.image, vault.disks, vault.update, vault.ip, vault.url], [false, false, null, null, null, null, null]);
});

test('variable values from Proxmox never leave the server', async () => {
  const w = world();
  assert.ok(!JSON.stringify([await w.apps.overview(), await w.apps.one(9901)]).includes('hunter22'));
});

test('network speed comes from two readings and a restart does not make it negative', async () => {
  const w = world();
  await w.apps.overview();
  w.later(10000);
  Object.assign(w.answers['/nodes/localhost/lxc'][0], { netin: 51000, netout: 20100 });
  assert.deepEqual(find(await w.apps.overview(), 9901).net, { in: 5000, out: 2000 });
  w.later(10000);
  Object.assign(w.answers['/nodes/localhost/lxc'][0], { netin: 5, netout: 5 });
  assert.equal(find(await w.apps.overview(), 9901).net, null);
});

test('each source fails alone and keeps its last figures with their date', async () => {
  const w = world();
  await w.apps.overview();
  const first = new Date(w.now).toISOString();
  w.later(60000);
  w.hostDown = true;
  w.answers['/nodes/localhost/lxc'][0].mem = 20;
  let o = await w.apps.overview();
  assert.deepEqual([o.sources.host, o.sources.proxmox], [{ asOf: first, error: 'The host does not answer.', late: false }, { asOf: new Date(w.now).toISOString(), error: null, late: false }]);
  assert.deepEqual([find(o, 9901).memory.used, find(o, 9901).image], [20, 'docker.io/x/lab']);
  w.later(60000);
  w.pveDown = true;
  o = await w.apps.overview();
  assert.equal(o.sources.proxmox.error, 'Proxmox does not answer.');
  assert.equal(find(o, 9901).memory.used, 20);
});

test('without ever an answer it says so instead of inventing figures', async () => {
  const w = world();
  w.pveDown = w.hostDown = true;
  const o = await w.apps.overview();
  assert.deepEqual([o.apps, o.host, o.sources.proxmox.asOf], [[], null, null]);
});

test('simultaneous requests share one reading and slow figures are not read every time', async () => {
  const w = world();
  await Promise.all([w.apps.overview(), w.apps.overview(), w.apps.overview()]);
  const count = (what) => w.asked.filter((a) => a === what).length;
  assert.equal(count('apps'), 1);
  w.later(6000);
  await w.apps.overview();
  assert.deepEqual([count('apps'), count('disks'), count('latest'), count('/nodes/localhost/lxc/9901/config')], [2, 1, 1, 1]);
});

test('a terminal opens only when the host says that the image has a shell', async () => {
  const w = world();
  assert.match(await w.apps.mayOpen(202), /not managed/);
  assert.ok(!w.asked.includes('terminal'), 'the host was not asked to change it');
  w.host.terminal = { vmid: 9901, shell: true };
  assert.equal(await w.apps.mayOpen(9901), null);
  w.refuse = { terminal: 'This image has no shell, so there is no terminal to open.' };
  assert.match(await w.apps.mayOpen(9901), /no shell/);
});

test('history keeps gaps as null', async () => {
  const w = world();
  const { range, points } = await w.apps.history(9901, 'day');
  assert.equal(range, 'day');
  assert.deepEqual(points[0], { t: '1970-01-01T00:00:00.000Z', cpu: null, memory: null, netIn: null, netOut: null, disk: null });
  assert.deepEqual(points[95], { t: '1970-01-01T00:01:35.000Z', cpu: 0.5, memory: 7, netIn: 1, netOut: 2, disk: 3 });
  await assert.rejects(w.apps.history(9901, 'year'), /range/);
  await assert.rejects(w.apps.history(300, 'day'), (e) => e.status === 404);
});

test('only a listed app without an operation may be acted on', async () => {
  const w = world();
  assert.equal(await w.apps.mayAct(9901), null);
  assert.match(await w.apps.mayAct(202), /not managed/);
  assert.match(await w.apps.mayAct(300), /not managed/);
  w.host.apps.apps[0].operation = { id: 'abcdefghij', kind: 'update', step: 'sync', outcome: null };
  assert.match(await w.apps.mayAct(9901), /operation/);
  w.hostDown = true;
  assert.match(await w.apps.mayAct(9901), /does not answer/);
});

test('a source that hangs from the start does not hold the rest', async () => {
  const w = world();
  w.hang = new Set(['apps']);
  let from = Date.now();
  const first = await w.apps.overview();
  assert.ok(Date.now() - from < 400);
  assert.deepEqual([first.sources.proxmox.error, first.apps.length], [null, 2]);
  assert.match(first.sources.host.error, /too long/);
  w.free();
  await new Promise((done) => setTimeout(done, 5));
  assert.equal((await w.apps.overview()).sources.host.error, null);
  // And when it hangs after having answered, its last figures stay.
  w.later(5000);
  w.hang = new Set(['/nodes/localhost/lxc']);
  from = Date.now();
  const second = await w.apps.overview();
  assert.ok(Date.now() - from < 400);
  assert.match(second.sources.proxmox.error, /too long/);
  assert.equal(second.apps.length, 2);
});

test('slow disk figures do not hold the apps', async () => {
  const w = world();
  w.hang = new Set(['disks', 'latest', 'candidates']);
  const from = Date.now();
  const seen = await w.apps.overview();
  assert.ok(Date.now() - from < 400);
  assert.deepEqual([seen.sources.host.error, find(seen, 9901).image, find(seen, 9901).disks], [null, 'docker.io/x/lab', null]);
  w.free();
  w.later(5000);
  assert.equal(find(await w.apps.overview(), 9901).disks.length, 1);
});

test('an app is not said to be missing when the server did not answer', async () => {
  const w = world();
  w.hang = new Set(['/nodes/localhost/lxc']);
  await assert.rejects(w.apps.one(9901), (e) => e.status === 503);
});

test('an app made after the last list is not missing while the new list is late', async () => {
  const w = world();
  await w.apps.overview();
  w.answers['/nodes/localhost/lxc'].push({ vmid: 9905, name: 'fresh', status: 'running', tags: 'oci' });
  w.answers['/nodes/localhost/lxc/9905/config'] = config();
  w.later(5000);
  w.hang = new Set(['/nodes/localhost/lxc']);
  await assert.rejects(w.apps.one(9905), (e) => e.status === 503);
  w.free();
  await new Promise((done) => setTimeout(done, 5));
  assert.equal((await w.apps.one(9905)).name, 'fresh');
  await assert.rejects(w.apps.one(9906), (e) => e.status === 404);
});

test('a storage that is off does not hold the apps', async () => {
  const w = world();
  w.hang = new Set(['/nodes/localhost/storage']);
  const seen = await w.apps.overview();
  assert.deepEqual([seen.sources.proxmox.error, seen.apps.length, seen.host.storages], [null, 2, []]);
  w.free();
  await new Promise((done) => setTimeout(done, 5));
  w.later(5000);
  assert.equal((await w.apps.overview()).host.storages.length, 2);
});

test('a source that was late once is given its time again when its answer comes', async () => {
  const w = world();
  w.hang = new Set(['apps']);
  assert.match((await w.apps.overview()).sources.host.error, /too long/);
  w.free();
  await new Promise((go) => setTimeout(go, 10));
  assert.equal(w.apps.connected(), true);
  w.later(5000);
  w.hang = new Set(['apps']);
  setTimeout(w.free, 50); // more than the moment given to a source in trouble, less than the patience
  assert.equal((await w.apps.overview()).sources.host.error, null);
});

test('a source that is slow, and answered a moment ago, is late and not down', async () => {
  const w = world();
  await w.apps.overview();
  w.later(5000);
  w.hang = new Set(['apps']);
  const slow = (await w.apps.overview()).sources.host;
  assert.match(slow.error, /too long/);
  assert.equal(slow.late, true);
  w.later(60000);
  assert.equal((await w.apps.overview()).sources.host.late, false, 'after a minute without an answer it is down');
});

test('a change does not make what was known before it unreadable', async () => {
  const w = world();
  const before = (await w.apps.overview()).sources.host.asOf;
  w.apps.changed(9901);
  w.hang = new Set(['apps']);
  const slow = (await w.apps.overview()).sources.host;
  assert.deepEqual([slow.asOf, slow.late], [before, true]);
});

test('a change while it is being read makes it be read again', async () => {
  const w = world();
  w.hang = new Set(['apps']);
  const reading = w.apps.overview();
  await new Promise((go) => setTimeout(go, 10));
  w.apps.changed(9901);
  w.free();
  await reading;
  const asked = () => w.asked.filter((a) => a === 'apps').length;
  const before = asked();
  await w.apps.overview();
  assert.equal(asked(), before + 1);
  await w.apps.overview();
  assert.equal(asked(), before + 1);
});

test('changing the server halfway mixes nothing of both in one picture', async () => {
  const w = world();
  await w.apps.overview();
  w.later(5000);
  w.hang = new Set(['apps']);
  const asked = w.apps.overview();
  await new Promise((go) => setTimeout(go, 10));
  w.apps.forget();
  w.free();
  const o = await asked;
  assert.deepEqual([o.sources.host.error, o.sources.proxmox.error, o.apps.length], [null, null, 2]);
});

test('a source that never answered is not late but down', async () => {
  const w = world();
  w.hang = new Set(['apps']);
  assert.equal((await w.apps.overview()).sources.host.late, false);
});

test('an answer of the server before is not taken for one of the new one', async () => {
  const w = world();
  w.hang = new Set(['apps']);
  await w.apps.overview();
  w.apps.forget();
  w.free();
  await new Promise((go) => setTimeout(go, 10));
  assert.deepEqual([w.apps.connected(), w.apps.listed()], [false, []]);
  await w.apps.overview();
  assert.deepEqual([w.apps.connected(), w.apps.listed().length], [true, 1]);
});

test('a list of the server before that comes late brings nothing of it to the new one', async () => {
  for (const late of ['/nodes/localhost/lxc', '/nodes/localhost/lxc/202/config', '/nodes/localhost/lxc/202/rrddata', 'apps']) {
    const w = world();
    w.hang = new Set([late]);
    await w.apps.overview();
    w.apps.forget();
    w.asked.length = 0;
    w.free();
    await new Promise((go) => setTimeout(go, 10));
    assert.deepEqual(w.asked, [], `${late}: nothing more is asked of it`);
    w.answers['/nodes/localhost/lxc/9901/config'] = config({ net0: 'name=eth0,ip=192.0.2.99/24' });
    const lab = find(await w.apps.overview(), 9901);
    assert.deepEqual([lab.ip, lab.net], ['192.0.2.99', null], late);
  }
});
