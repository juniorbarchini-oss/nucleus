import test from 'node:test';
import assert from 'node:assert/strict';
import ssh2 from 'ssh2';
import { makeConsole } from '../console.js';
import { fakePve, fakeSsh } from './fakes.js';
import { PASSWORD, folder, start } from './helper.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const ID = 'abcdefghij';
const NEW = { id: ID, vmid: 9910, name: 'new', image: 'docker.io/x/new', tag: '1', digest: DIGEST, env: { KEY: 'hunter22' } };

// The console connected to a fake Proxmox and a fake host program, through its real first setup.
const machines = new Map(); // SSH port -> that machine
async function machine(t, dir, node = 'pve1') {
  const pve = await fakePve(t, dir, {
    'GET /version': { version: '9.3.1' }, 'GET /access/permissions': { '/': { 'VM.Audit': 1 } },
    'GET /nodes': [{ node }],
    'GET /nodes/localhost/status': { cpu: 0.1, cpuinfo: { cpus: 8 }, loadavg: ['1', '1', '1'], memory: { used: 1, total: 2 }, uptime: 5 },
    'GET /nodes/localhost/storage': [{ storage: 'hdd2', type: 'lvmthin', active: 1, used: 1, total: 10, avail: 9, content: 'rootdir,images' }, { storage: 'pbs', type: 'pbs', active: 1, used: 1, total: 10, avail: 9, content: 'backup' }],
    'GET /nodes/localhost/network': [{ iface: 'vmbr0', cidr: '192.0.2.5/24', gateway: '192.0.2.1' }, { iface: 'vmbr1' }],
    'GET /cluster/resources': [{ vmid: 100 }, { vmid: 9900 }, { vmid: 9901 }],
    'GET /nodes/localhost/lxc': [{ vmid: 9901, name: 'lab', status: 'running', tags: 'oci' }],
    'GET /nodes/localhost/lxc/9901/config': { net0: 'ip=192.0.2.9/24' }, 'GET /nodes/localhost/lxc/9901/rrddata': [],
    'POST /nodes/localhost/lxc/9901/status/reboot': 'UPID',
  });
  const lab = { vmid: 9901, uid: 'u1', name: 'lab', image: 'docker.io/x/lab', running: true, tag: '1', digest: DIGEST, operation: null, health: { type: 'running' }, ephemeral: [] };
  const op = { id: ID, kind: 'update', vmid: 9901, name: 'lab', tag: '2', created: '', step: 'cleanup', outcome: 'updated', detail: '', resolved: false };
  const got = [];
  const answers = {
    apps: () => ({ apps: [lab], only: '9900-9999' }), disks: () => ({ disks: {} }), latest: () => ({ latest: {} }), candidates: () => ({ candidates: [] }),
    operations: () => ({ operations: [op] }), status: () => op, events: () => ({ events: [{ n: 1, t: '', step: 'check', kind: 'step', text: '' }] }),
    tags: () => ({ tags: ['1', '1.0', '2.0', '1.5'] }), backups: () => ({ backups: [] }), variables: () => ({ revision: 'r', env: { A: 'hunter22' }, image: [] }),
    check: () => ({ vmid: 9901, tag: '2', digest: DIGEST, update: true, problems: [] }), inspect: () => ({ image: 'x' }),
    enroll: () => ({ vmid: 9901 }), unlist: () => ({ vmid: 9901, listed: false }),
  };
  const ssh = await fakeSsh(t, {
    async command(command, input, _channel, state) {
      if (command.startsWith('sh -c') && !command.includes('install.sh')) return ''; // it takes the key of the command out
      if (command.startsWith('sh -c')) {
        state.allowed = /ssh-ed25519 \S+/.exec(command)[0];
        return '{"token": "oci-console@pve!console=token-secret"}\n';
      }
      const [verb, ...args] = command.split(' ');
      got.push([verb, args, input ? JSON.parse(input) : undefined]);
      if (verb === 'follow') return '';
      return `${JSON.stringify(answers[verb] ? await answers[verb](...args) : { operation: args.at(-1) })}\n`;
    },
  });
  machines.set(ssh.port, ssh);
  return { pve, ssh, got, answers, lab, place: { url: pve.url, host: '127.0.0.1', port: ssh.port } };
}
async function connected(t, options = {}) {
  const dir = folder(t);
  const one = await machine(t, dir);
  const logs = [];
  let console_;
  const c = await start(t, { dir, log: (l) => logs.push(l), extend: (app_, parts) => { console_ = makeConsole(app_, { ...parts, tick: 20, ...options }); }, servers: () => console_?.servers() ?? [] });
  t.after(() => console_.close());
  const cookie = await c.setup();
  const api = (method, url, body) => c.call(method, url, { body, cookie });
  return { ...c, ...one, api, cookie, logs, dir, console: console_ };
}
// What a person does: looks, pastes the command on the server, and connects.
async function join(c, place, more = {}) {
  const { body: seen } = await c.api('POST', '/api/servers/probe', place);
  machines.get(place.port).state.allowed = seen.publicKey;
  return c.api('POST', '/api/servers', { ...place, certificate: seen.certificate.fingerprint, hostKey: seen.hostKey, publicKey: seen.publicKey, ...more });
}
async function withServer(t, options) {
  const c = await connected(t, options);
  const made = await join(c, c.place);
  assert.equal(made.status, 200, made.text);
  c.made = made.body;
  c.got.length = 0;
  return c;
}

test('first setup shows both identities, installs and connects', async (t) => {
  const c = await connected(t);
  assert.deepEqual((await c.api('GET', '/api/servers')).body, []);
  assert.equal((await c.api('GET', '/api/overview')).status, 503);
  const { body: seen } = await c.api('POST', '/api/servers/probe', c.place);
  assert.equal(seen.hostKey, c.ssh.fingerprint);
  assert.equal(c.pve.seen.length + c.ssh.state.commands.length, 0);
  const wrong = await c.api('POST', '/api/servers', { ...c.place, certificate: 'AA', hostKey: seen.hostKey, publicKey: seen.publicKey });
  assert.equal(wrong.status, 400);
  assert.equal(c.ssh.state.commands.length, 0); // nothing installed when Proxmox is not the confirmed one
  const wanted = { ...c.place, certificate: seen.certificate.fingerprint, hostKey: seen.hostKey, publicKey: seen.publicKey };
  const early = await c.api('POST', '/api/servers', wanted);
  assert.deepEqual([early.status, /Run the command there first/.test(early.text)], [409, true]);
  c.ssh.state.allowed = seen.publicKey;
  assert.equal((await c.api('POST', '/api/servers', { ...wanted, publicKey: 'ssh-ed25519 AAAA' })).status, 400);
  assert.equal((await c.api('POST', '/api/servers', { ...wanted, host: 'localhost' })).status, 400, 'it was offered for another address');
  const { body } = await c.api('POST', '/api/servers', wanted);
  assert.equal((await c.api('POST', '/api/servers', wanted)).status, 400, 'a key is good once');
  assert.deepEqual(body, { ok: true, id: 'pve1', name: 'pve1', warnings: [] });
  const { body: [server], text } = await c.api('GET', '/api/servers');
  assert.deepEqual([server.name, server.connected, server.only], ['pve1', true, '9900-9999']);
  const state = await c.api('GET', '/api/state');
  assert.deepEqual([state.body.servers, state.body.secure], [[{ id: 'pve1', name: 'pve1', connected: true }], false]);
  assert.deepEqual((await c.call('GET', '/api/state')).body.servers, []);
  assert.ok(!/token-secret|PRIVATE/.test(text + state.text + JSON.stringify(c.logs)));
});

test('a token that can do too much is reported', async (t) => {
  const c = await connected(t);
  c.pve.answers['GET /access/permissions'] = { '/': { 'VM.Audit': 1, 'VM.Allocate': 1 } };
  const { body: seen } = await c.api('POST', '/api/servers/probe', c.place);
  c.ssh.state.allowed = seen.publicKey;
  const { body } = await c.api('POST', '/api/servers', { ...c.place, certificate: seen.certificate.fingerprint, hostKey: seen.hostKey, publicKey: seen.publicKey });
  assert.match(body.warnings[0], /VM.Allocate on \//);
});

test('a viewer looks and changes nothing', async (t) => {
  const c = await withServer(t);
  await c.api('POST', '/api/users', { name: 'eve', password: PASSWORD, role: 'viewer' });
  const cookie = await c.signIn('eve');
  const open = ['/api/overview', '/api/servers/:server/apps/:vmid', '/api/servers/:server/apps/:vmid/history', '/api/operations', '/api/operations/:id', '/api/live', '/api/usage', '/api/storage', '/api/state', '/api/health', '/api/version', '/api/docker/:host/:name', '/api/systems', '/api/systems/:system'];
  for (const r of c.app.routes) {
    if (r.method === 'GET') assert.equal(open.includes(r.path), r.role !== 'admin', r.path);
    else assert.ok(r.role === 'admin' || /^\/api\/(setup|login|logout|account\/)/.test(r.path), r.path);
  }
  assert.equal((await c.call('GET', '/api/overview', { cookie })).status, 200);
  assert.equal((await c.call('POST', '/api/servers/pve1/apps/9901/power', { cookie, body: { action: 'reboot' } })).status, 403);
  assert.equal((await c.call('GET', '/api/servers/pve1/apps/9901/variables', { cookie })).status, 403);
});

test('the version of the console is for everybody, and only an admin makes it look', async (t) => {
  let asked = 0;
  const c = await withServer(t, { release: { current: '1.0.0', ask: async () => { asked += 1; return { tag_name: 'v1.0.1', body: 'Fixes' }; } }, program: { current: '1.0.0' } });
  c.answers.version = () => ({ version: '1.0.0' });
  await c.api('POST', '/api/users', { name: 'eve', password: PASSWORD, role: 'viewer' });
  const cookie = await c.signIn('eve');
  const first = (await c.call('GET', '/api/version', { cookie })).body;
  assert.deepEqual([first.current, first.latest, first.available, first.everyHours, first.self, asked], ['1.0.0', null, false, 12, null, 0]);
  assert.equal((await c.call('POST', '/api/version/check', { cookie })).status, 403);
  const seen = (await c.api('POST', '/api/version/check')).body;
  assert.deepEqual([seen.latest, seen.available, seen.notes, seen.programs, asked], ['1.0.1', true, 'Fixes', { pve1: { version: '1.0.0', state: 'current', error: null } }, 1]);
});

test('looking only for a new version does not touch the program on the server', async (t) => {
  let asked = 0;
  let upgraded = 0;
  const c = await withServer(t, { release: { current: '1.0.1', ask: async () => { asked += 1; return { tag_name: 'v1.0.1', body: '' }; } }, program: { current: '1.0.1' } });
  c.answers.version = () => ({ version: '1.0.0' });
  c.answers.upgrade = () => { upgraded += 1; return { version: '1.0.1' }; };
  await c.api('POST', '/api/version/check', { program: false });
  assert.deepEqual([asked, upgraded], [1, 0]);
  await c.api('POST', '/api/version/check', {});
  assert.deepEqual([asked, upgraded], [2, 1]);
});

test('power only for a listed app without an operation', async (t) => {
  const c = await withServer(t);
  assert.equal((await c.api('POST', '/api/servers/pve1/apps/9901/power', { action: 'reboot' })).status, 200);
  assert.equal((await c.api('POST', '/api/servers/pve1/apps/202/power', { action: 'stop' })).status, 409);
  c.answers.apps = () => ({ apps: [{ vmid: 9901, name: 'lab', image: 'x', tag: '1', digest: DIGEST, operation: { id: ID, outcome: null } }] });
  assert.equal((await c.api('POST', '/api/servers/pve1/apps/9901/power', { action: 'reboot' })).status, 409);
  assert.equal(c.pve.seen.filter((r) => r.method === 'POST').length, 1);
});

test('changes reach the host with the ID of the page and never through a command line', async (t) => {
  const c = await withServer(t);
  const { id, vmid, ...rest } = NEW;
  assert.deepEqual((await c.api('POST', '/api/servers/pve1/apps', NEW)).body, { operation: ID });
  assert.deepEqual(c.got.find(([v]) => v === 'create'), ['create', ['9910', ID], rest]);
  const change = { revision: 'r', set: { A: 'hunter22' }, remove: [] };
  assert.equal((await c.api('POST', '/api/servers/pve1/apps/9901/variables', { id: ID, ...change })).status, 200);
  assert.deepEqual(c.got.find(([v]) => v === 'set-variables'), ['set-variables', ['9901', ID], change]);
  assert.equal((await c.api('POST', '/api/servers/pve1/apps/9901/variables', { ...change })).status, 400);
  assert.ok(!JSON.stringify([c.logs, c.ssh.state.commands]).includes('hunter22'));
});

test('going back asks for the name of the app', async (t) => {
  const c = await withServer(t);
  const volid = 'pbs:backup/ct/9901/2026-12-23T21:41:40Z';
  assert.equal((await c.api('POST', '/api/servers/pve1/apps/9901/rollback', { id: ID, volid, confirm: 'yes' })).status, 400);
  assert.ok(!c.got.some(([v]) => v === 'rollback'));
  assert.equal((await c.api('POST', '/api/servers/pve1/apps/9901/rollback', { id: ID, volid, confirm: 'lab' })).status, 200);
  assert.deepEqual(c.got.find(([v]) => v === 'rollback')[1], ['9901', volid, ID]);
});

test('deleting asks for the name of an app that is off', async (t) => {
  const c = await withServer(t);
  assert.equal((await c.api('POST', '/api/servers/pve1/apps/9901/delete', { id: ID, confirm: 'yes' })).status, 400);
  assert.equal((await c.api('POST', '/api/servers/pve1/apps/77777/delete', { id: ID, confirm: 'lab' })).status, 404);
  assert.match((await c.api('POST', '/api/servers/pve1/apps/9901/delete', { id: ID, uid: 'before', confirm: 'lab' })).body.error, /another app/);
  assert.equal((await c.api('GET', '/api/servers/pve1/apps/9901')).body.uid, 'u1');
  const answer = await c.api('POST', '/api/servers/pve1/apps/9901/delete', { id: ID, uid: 'u1', confirm: 'lab' });
  assert.equal(answer.status, 409, 'it is on');
  assert.ok(!c.got.some(([v]) => v === 'delete'));
  c.lab.running = false;
  assert.equal((await c.api('POST', '/api/servers/pve1/apps/9901/delete', { id: ID, uid: 'u1', confirm: 'lab' })).status, 200);
  assert.deepEqual(c.got.find(([v]) => v === 'delete'), ['delete', ['9901', ID], { name: 'lab', uid: 'u1' }]);
});

test('reading for the forms', async (t) => {
  const c = await withServer(t);
  assert.deepEqual((await c.api('GET', '/api/servers/pve1/options')).body, {
    storages: [{ name: 'hdd2', type: 'lvmthin', free: 9, apps: true, backups: false }, { name: 'pbs', type: 'pbs', free: 9, apps: false, backups: true }],
    bridges: ['vmbr0', 'vmbr1'], nextVmid: 9902, gateway: '192.0.2.1', prefix: 24,
  });
  assert.deepEqual((await c.api('GET', '/api/servers/pve1/apps/9901/tags')).body, { tags: ['2.0', '1.5', '1.0', '1'] });
  assert.equal((await c.api('GET', '/api/servers/pve1/apps/9901/check?tag=2')).body.update, true);
  assert.equal((await c.api('GET', '/api/servers/pve1/image?image=docker.io%2Fx%2Fnew&tag=1')).status, 200);
  assert.equal((await c.api('GET', '/api/servers/pve1/image?image=a%20b&tag=1')).status, 400);
  assert.equal((await c.api('GET', `/api/operations/${ID}?from=1`)).body.events.length, 1);
  assert.equal((await c.api('GET', '/api/servers/pve1/apps/9901%2F..%2F202/variables')).status, 400);
});

test('versions are looked up when asked', async (t) => {
  const c = await withServer(t);
  assert.deepEqual((await c.api('POST', '/api/versions/check', {})).body.checked, [{ server: 'pve1', vmid: 9901, error: null }]);
  assert.equal((await c.api('GET', '/api/overview')).body.apps[0].checkError, null);
});

test('the live stream sends the picture, and ends with the session', async (t) => {
  const c = await withServer(t, { beat: 30 });
  assert.equal((await fetch(`${c.base}/api/live`)).status, 401);
  const res = await fetch(`${c.base}/api/live`, { headers: { cookie: c.cookie } });
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader();
  let text = '';
  while (!text.includes('event: overview')) text += Buffer.from((await reader.read()).value).toString();
  assert.ok(text.includes('"apps"'));
  await c.api('POST', '/api/logout');
  while (!(await reader.read()).done);
});

test('after a restart the connection is still there', async (t) => {
  const c = await withServer(t);
  let again;
  const second = await start(t, { dir: c.dir, extend: (app, parts) => { again = makeConsole(app, { ...parts, tick: 20 }); }, servers: () => again?.servers() ?? [] });
  t.after(() => again.close());
  const cookie = await second.signIn();
  assert.equal((await second.call('GET', '/api/overview', { cookie })).body.servers[0].name, 'pve1');
});

test('an app without an image is managed, but never looked up in a registry', async (t) => {
  const c = await withServer(t);
  const { image, tag, digest, ...plain } = c.answers.apps().apps[0];
  c.answers.apps = () => ({ apps: [{ ...plain, image: null, tag: null, digest: null }], only: null });
  const body = { image: null, backup_storage: 'pbs', health: { type: 'running' } };
  const answer = await c.api('POST', '/api/servers/pve1/apps/9901/enroll', body);
  assert.equal(answer.status, 200);
  assert.deepEqual([answer.body.listed, answer.body.image, answer.body.update], [true, null, null]);
  assert.deepEqual(c.got.find(([verb]) => verb === 'enroll'), ['enroll', ['9901'], body]);
  assert.equal((await c.api('GET', '/api/servers/pve1/apps/9901/tags')).status, 409);
  assert.deepEqual((await c.api('POST', '/api/versions/check', {})).body, { checked: [] });
  assert.deepEqual(c.got.filter(([verb]) => verb === 'tags' || verb === 'check'), []);
  assert.equal((await c.api('POST', '/api/servers/pve1/apps/9901/power', { action: 'reboot' })).status, 200);
  const update = { id: ID, server: 'pve1', vmid: 9901, tag: '2', digest: DIGEST };
  assert.equal((await c.api('POST', '/api/queue', { items: [{ ...update, id: 'bbbbbbbbbb', vmid: 9902 }, update] })).status, 409);
  assert.deepEqual(c.got.filter(([verb]) => verb === 'update'), []); // the good one does not start alone either
});

test('listing an app again forgets the update that was found before', async (t) => {
  const c = await withServer(t);
  c.answers.tags = () => ({ tags: ['1', '2'] });
  await c.api('POST', '/api/versions/check', {});
  assert.equal((await c.api('GET', '/api/servers/pve1/apps/9901')).body.update.tag, '2');
  const answer = await c.api('POST', '/api/servers/pve1/apps/9901/enroll', {});
  assert.deepEqual([answer.body.update, answer.body.checkedAt], [null, null]);
});

test('what a container is comes from the host, with the newest versions first', async (t) => {
  const c = await withServer(t, { search: async (q) => [{ name: `docker.io/${q}/app`, description: '', official: false }] });
  c.answers.identify = (vmid, image = null, tag = null) => ({ vmid: Number(vmid), image, tag, tags: ['1.9', 'latest', '1.10'] });
  assert.deepEqual((await c.api('GET', '/api/servers/pve1/candidates/9901')).body, { vmid: 9901, image: null, tag: null, tags: ['1.10', '1.9', 'latest'] });
  await c.api('GET', '/api/servers/pve1/candidates/9901?image=docker.io%2Fx%2Fapp&tag=1.9');
  assert.deepEqual(c.got.filter(([v]) => v === 'identify').map(([, args]) => args), [['9901'], ['9901', 'docker.io/x/app', '1.9']]);
  for (const bad of ['?tag=1', '?image=a%20b', '?image=x/y&tag=-1']) assert.equal((await c.api('GET', `/api/servers/pve1/candidates/9901${bad}`)).status, 400, bad);
  c.answers.compare = (vmid, image, digest) => ({ vmid: Number(vmid), image, digest, files: 5, changed: 0, names: [] });
  const digest = `sha256:${'a'.repeat(64)}`;
  assert.equal((await c.api('GET', `/api/servers/pve1/candidates/9901/compare?image=docker.io/x/app&digest=${digest}`)).body.files, 5);
  assert.deepEqual(c.got.find(([v]) => v === 'compare')[1], ['9901', 'docker.io/x/app', digest]);
  for (const bad of ['', '?image=docker.io/x/app', `?digest=${digest}`, '?image=docker.io/x/app&digest=1.9']) assert.equal((await c.api('GET', `/api/servers/pve1/candidates/9901/compare${bad}`)).status, 400, bad);
  c.answers.find = (vmid, image) => ({ vmid: Number(vmid), image, tag: '1.9' });
  assert.equal((await c.api('GET', '/api/servers/pve1/candidates/9901/version?image=docker.io/x/app')).body.tag, '1.9');
  assert.equal((await c.api('GET', '/api/servers/pve1/candidates/9901/version')).status, 400);
  assert.deepEqual((await c.api('GET', '/api/images?q=%20me%20')).body.images[0].name, 'docker.io/me/app');
  assert.equal((await c.api('GET', '/api/images?q=a')).status, 400);
});

test('with the server off, its last picture comes back without waiting for it each time', async (t) => {
  const c = await withServer(t);
  await c.api('GET', '/api/overview');
  await c.pve.close();
  await c.ssh.close();
  await new Promise((done) => setTimeout(done, 4100));
  await c.api('GET', '/api/overview');
  const from = Date.now();
  const { body } = await c.api('GET', '/api/overview');
  assert.ok(Date.now() - from < 1500);
  assert.ok(body.sources.proxmox.pve1.proxmox.error && body.sources.proxmox.pve1.host.error);
  assert.equal(body.apps.length, 1);
});

test('a server that answers slowly is not shown as disconnected', async (t) => {
  const c = await withServer(t);
  assert.equal((await c.api('GET', '/api/servers')).body[0].connected, true);
  const [answer] = c.pve.server.listeners('request');
  c.pve.server.removeAllListeners('request');
  let wait = 60000; // longer than the page waits
  c.pve.server.on('request', (req, res) => { setTimeout(answer, wait, req, res).unref(); });
  await new Promise((done) => setTimeout(done, 4100)); // until the last reading is no longer used
  assert.equal((await c.api('GET', '/api/servers')).body[0].connected, true);
  assert.equal((await c.api('GET', '/api/state')).body.servers[0].connected, true, 'both say the same');
  wait = 0;
  await c.pve.close();
  await new Promise((done) => setTimeout(done, 300));
  assert.equal((await c.api('GET', '/api/servers')).body[0].connected, false);
  assert.equal((await c.api('GET', '/api/state')).body.servers[0].connected, false);
});

test('two servers with an app of the same number are never mixed', async (t) => {
  const c = await withServer(t);
  const other = await machine(t, folder(t), 'pve2');
  other.lab.name = 'other';
  const made = await join(c, other.place);
  assert.deepEqual(made.body, { ok: true, id: 'pve2', name: 'pve2', warnings: [] });
  other.got.length = 0;
  const { body: seen } = await c.api('GET', '/api/overview');
  assert.deepEqual(seen.servers.map((s) => [s.id, s.host.cores]), [['pve1', 8], ['pve2', 8]]);
  assert.deepEqual(seen.apps.map((a) => [a.server, a.vmid, a.name]), [['pve1', 9901, 'lab'], ['pve2', 9901, 'other']]);

  assert.equal((await c.api('POST', '/api/servers/pve2/apps/9901/power', { action: 'reboot' })).status, 200);
  assert.deepEqual([c.pve, other.pve].map((p) => p.seen.filter((r) => r.method === 'POST').length), [0, 1]);
  assert.equal((await c.api('POST', '/api/servers/pve2/apps/9901/rollback', { id: ID, volid: 'pbs:backup/ct/9901/2026-12-23T21:41:40Z', confirm: 'lab' })).status, 400, 'the name of the other one');
  assert.equal((await c.api('POST', '/api/servers/pve3/apps/9901/power', { action: 'reboot' })).status, 404);

  // A version found on one says nothing about the other.
  other.answers.tags = () => ({ tags: ['1', '7'] });
  assert.deepEqual((await c.api('POST', '/api/versions/check', { server: 'pve2', vmid: 9901 })).body.checked, [{ server: 'pve2', vmid: 9901, error: null }]);
  assert.deepEqual((await c.api('GET', '/api/overview')).body.apps.map((a) => a.update?.tag ?? null), [null, '7']);
  assert.equal((await c.api('POST', '/api/versions/check', { vmid: 9901 })).status, 400);

  const second = 'bbbbbbbbbb';
  await c.api('POST', '/api/queue', { items: [{ id: second, server: 'pve2', vmid: 9901, tag: '7', digest: DIGEST }] });
  for (let i = 0; i < 200 && !other.got.some(([v]) => v === 'update'); i++) await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(other.got.find(([v]) => v === 'update')[1], ['9901', '7', DIGEST, second]);
  assert.ok(!c.got.some(([v]) => v === 'update'));
  assert.equal((await c.api('POST', '/api/queue', { items: [{ id: ID, vmid: 9901, tag: '7', digest: DIGEST }] })).status, 400, 'without its server');

  const { body: list } = await c.api('GET', '/api/operations');
  assert.deepEqual([list.operations.map((o) => o.server).sort(), list.sources], [['pve1', 'pve2'], { proxmox: {}, docker: {} }]);
  assert.deepEqual((await c.api('GET', '/api/storage')).body.servers.map((s) => s.id), ['proxmox/pve1', 'proxmox/pve2']);
  // The queue writes when its work ends, and the folder goes away with the test.
  for (let i = 0; i < 200 && (await c.api('GET', '/api/overview')).body.queue.some((q) => q.state === 'running'); i++) await new Promise((done) => setTimeout(done, 10));
});

test('one server that is off neither hides nor stops the other', async (t) => {
  const c = await withServer(t, { docker: { patience: 200 } });
  const other = await machine(t, folder(t), 'pve2');
  await join(c, other.place);
  await c.api('GET', '/api/overview');
  await c.pve.close();
  await c.ssh.close();
  const items = [['aaaaaaaaaa', 'pve1'], ['bbbbbbbbbb', 'pve2']].map(([id, server]) => ({ id, server, vmid: 9901, tag: '2', digest: DIGEST }));
  assert.equal((await c.api('POST', '/api/queue', { items })).status, 200);
  for (let i = 0; i < 200 && !other.got.some(([v]) => v === 'update'); i++) await new Promise((done) => setTimeout(done, 5));
  assert.ok(other.got.some(([v]) => v === 'update'));
  const { body } = await c.api('GET', '/api/operations');
  assert.deepEqual([[...new Set(body.operations.map((o) => o.server))], Object.keys(body.sources.proxmox)], [['pve2'], ['pve1']]);
  assert.deepEqual((await c.api('GET', '/api/state')).body.servers.map((s) => s.id), ['pve1', 'pve2']);
});

test('a server is not connected twice, and connecting it again keeps its ID', async (t) => {
  const c = await withServer(t);
  assert.equal((await join(c, c.place)).status, 409);
  c.pve.answers['GET /nodes'] = [{ node: 'renamed' }];
  assert.deepEqual((await join(c, c.place, { id: 'pve1' })).body, { ok: true, id: 'pve1', name: 'renamed', warnings: [] });
  assert.deepEqual((await c.api('GET', '/api/servers')).body.map((s) => [s.id, s.name]), [['pve1', 'renamed']]);
  assert.equal((await join(c, c.place, { id: 'nobody' })).status, 404);
  assert.equal((await c.api('GET', '/api/servers/pve1/apps/9901')).status, 200);
});

test('connecting again never turns a server into another machine', async (t) => {
  const c = await withServer(t);
  const other = await machine(t, folder(t));
  const { status, body } = await join(c, other.place, { id: 'pve1' });
  assert.deepEqual([status, /Add it as another server/.test(body.error), other.ssh.state.commands], [409, true, []]);
  assert.deepEqual((await c.api('GET', '/api/servers')).body.map((s) => [s.id, s.hostKey]), [['pve1', c.ssh.fingerprint]]);
});

test('connecting again keeps the new key and token also when it is cut after them', async (t) => {
  const c = await withServer(t);
  const before = c.ssh.state.allowed;
  const list = c.answers.apps;
  c.answers.apps = () => ({ error: 'cut' }); // the check of the new key
  assert.notEqual((await join(c, c.place, { id: 'pve1' })).status, 200);
  assert.ok(c.ssh.state.commands.at(-1).includes('grep -vF'), 'the key of the command is taken out also when it fails');
  c.answers.apps = list;
  assert.notEqual(c.ssh.state.allowed, before);
  assert.equal((await c.api('GET', '/api/servers/pve1/apps/9901')).status, 200);
});

test('an order that was being decided does not reach a server on its way out', async (t) => {
  const c = await withServer(t);
  let decide;
  const deciding = new Promise((done) => { c.answers.apps = () => { done(); return new Promise((ok) => { decide = ok; }); }; });
  const power = c.api('POST', '/api/servers/pve1/apps/9901/power', { action: 'reboot' });
  await deciding;
  let leave;
  const leaving = new Promise((done) => { c.answers.leave = () => { done(); return new Promise((ok) => { leave = ok; }); }; });
  const removal = c.api('DELETE', '/api/servers/pve1');
  await leaving;
  decide({ apps: [c.lab], only: null });
  assert.equal((await power).status, 409);
  leave({ left: true });
  assert.equal((await removal).status, 200);
  assert.equal(c.pve.seen.filter((r) => r.method === 'POST').length, 0);
});

test('nor does going back to a backup', async (t) => {
  const c = await withServer(t);
  const list = c.answers.apps;
  let decide;
  const deciding = new Promise((done) => { c.answers.apps = () => { done(); return new Promise((ok) => { decide = ok; }); }; });
  const rollback = c.api('POST', '/api/servers/pve1/apps/9901/rollback', { id: ID, volid: 'pbs:backup/ct/9901/2026-12-23T21:41:40Z', confirm: 'lab' });
  await deciding;
  c.answers.apps = list;
  let leave;
  const leaving = new Promise((done) => { c.answers.leave = () => { done(); return new Promise((ok) => { leave = ok; }); }; });
  const removal = c.api('DELETE', '/api/servers/pve1');
  await leaving;
  decide({ apps: [c.lab], only: null });
  assert.equal((await rollback).status, 409);
  leave({ left: true });
  assert.equal((await removal).status, 200);
  assert.ok(!c.got.some(([v]) => v === 'rollback'));
});

test('a server that is being removed takes no orders', async (t) => {
  const c = await withServer(t);
  let answer;
  const asked = new Promise((done) => { c.answers.leave = () => { done(); return new Promise((ok) => { answer = ok; }); }; });
  const removal = c.api('DELETE', '/api/servers/pve1');
  await asked;
  assert.equal((await c.api('POST', '/api/servers/pve1/apps/9901/power', { action: 'reboot' })).status, 409);
  assert.ok((await c.api('POST', '/api/queue', { items: [{ server: 'pve1', vmid: 9901, tag: '2', digest: `sha256:${'a'.repeat(64)}` }] })).status >= 400);
  answer({ left: true });
  assert.deepEqual((await removal).body, { ok: true, command: null });
});

test('two servers with the same name are told apart, and Usage says which one is off', async (t) => {
  const c = await withServer(t);
  const other = await machine(t, folder(t));
  assert.deepEqual((await join(c, other.place)).body, { ok: true, id: 'pve1-2', name: 'pve1 (127.0.0.1)', warnings: [] });
  const third = await machine(t, folder(t));
  assert.equal((await join(c, third.place)).body.name, 'pve1 (127.0.0.1, 2)');
  await c.api('GET', '/api/usage');
  await other.pve.close();
  await other.ssh.close();
  await new Promise((done) => setTimeout(done, 4100));
  const { body } = await c.api('GET', '/api/usage');
  assert.deepEqual(body.groups.map((g) => g.where), ['pve1', 'pve1 (127.0.0.1)', 'pve1 (127.0.0.1, 2)']);
  assert.deepEqual(body.sources.map((s) => s.error === null), [true, false, true]);
});

test('a server is taken out, with its key and its token, and gets its address back if it returns', async (t) => {
  const c = await withServer(t);
  const other = await machine(t, folder(t), 'pve2');
  await join(c, other.place);
  other.answers.leave = () => ({ left: true });
  assert.equal((await c.api('DELETE', '/api/servers/nobody')).status, 404);
  assert.deepEqual((await c.api('DELETE', '/api/servers/pve2')).body, { ok: true, command: null });
  assert.ok(other.got.some(([v]) => v === 'leave'));
  assert.ok(!c.got.some(([v]) => v === 'leave'));
  assert.deepEqual((await c.api('GET', '/api/overview')).body.servers.map((s) => s.id), ['pve1']);
  assert.equal((await c.api('GET', '/api/servers/pve2/apps/9901')).status, 404);
  assert.equal((await join(c, other.place)).body.id, 'pve2', 'the same machine');
  await c.api('DELETE', '/api/servers/pve2');
  const twin = await machine(t, folder(t), 'pve2');
  assert.equal((await join(c, twin.place)).body.id, 'pve2-2', 'another one with that name');
});

test('a server that is off is taken out too, and one that is working is not', async (t) => {
  const c = await withServer(t, { docker: { patience: 300 } });
  c.answers.leave = () => ({ error: 'An operation is not finished on this host.' });
  const busy = await c.api('DELETE', '/api/servers/pve1');
  assert.deepEqual([busy.status, (await c.api('GET', '/api/servers')).body.length], [409, 1]);
  await c.ssh.close();
  const { body } = await c.api('DELETE', '/api/servers/pve1');
  assert.match(body.command, /oci-console remote.*pveum user token remove oci-console@pve console$/);
  assert.deepEqual((await c.api('GET', '/api/servers')).body, []);
});
