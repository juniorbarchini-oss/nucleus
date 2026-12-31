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
async function connected(t, options = {}) {
  const dir = folder(t);
  const pve = await fakePve(t, dir, {
    'GET /version': { version: '9.3.1' }, 'GET /access/permissions': { '/': { 'VM.Audit': 1 } },
    'GET /nodes': [{ node: 'pve1' }],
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
    password: 'root-password',
    command(command, input, _channel, state) {
      if (command.startsWith('sh -c')) {
        state.allowed = /ssh-ed25519 \S+/.exec(command)[0];
        return '{"token": "oci-console@pve!console=token-secret"}\n';
      }
      const [verb, ...args] = command.split(' ');
      got.push([verb, args, input ? JSON.parse(input) : undefined]);
      if (verb === 'follow') return '';
      return `${JSON.stringify(answers[verb] ? answers[verb](...args) : { operation: args.at(-1) })}\n`;
    },
  });
  const logs = [];
  let console_;
  const c = await start(t, { dir, log: (l) => logs.push(l), extend: (app_, parts) => { console_ = makeConsole(app_, { ...parts, tick: 20, ...options }); }, server: () => console_?.server() ?? null });
  t.after(() => console_.close());
  const cookie = await c.setup();
  const api = (method, url, body) => c.call(method, url, { body, cookie });
  const place = { url: pve.url, host: '127.0.0.1', port: ssh.port };
  return { ...c, api, cookie, pve, ssh, got, logs, answers, place, dir, lab };
}
async function withServer(t, options) {
  const c = await connected(t, options);
  const { body: seen } = await c.api('POST', '/api/server/probe', c.place);
  const made = await c.api('POST', '/api/server', { ...c.place, certificate: seen.certificate.fingerprint, hostKey: seen.hostKey, password: 'root-password' });
  assert.equal(made.status, 200, made.text);
  c.made = made.body;
  c.got.length = 0;
  return c;
}

test('first setup shows both identities, installs and connects', async (t) => {
  const c = await connected(t);
  assert.equal((await c.api('GET', '/api/server')).body, null);
  assert.equal((await c.api('GET', '/api/overview')).status, 503);
  const { body: seen } = await c.api('POST', '/api/server/probe', c.place);
  assert.equal(seen.hostKey, c.ssh.fingerprint);
  assert.equal(c.pve.seen.length + c.ssh.state.commands.length, 0);
  const wrong = await c.api('POST', '/api/server', { ...c.place, certificate: 'AA', hostKey: seen.hostKey, password: 'root-password' });
  assert.equal(wrong.status, 503);
  assert.equal(c.ssh.state.commands.length, 0); // nothing installed when Proxmox is not the confirmed one
  const { body } = await c.api('POST', '/api/server', { ...c.place, certificate: seen.certificate.fingerprint, hostKey: seen.hostKey, password: 'root-password' });
  assert.deepEqual(body, { ok: true, name: 'pve1', warnings: [] });
  const { body: server, text } = await c.api('GET', '/api/server');
  assert.deepEqual([server.name, server.connected, server.only], ['pve1', true, '9900-9999']);
  const state = await c.api('GET', '/api/state');
  assert.deepEqual([state.body.server, state.body.secure], [{ name: 'pve1', connected: true }, false]);
  assert.equal((await c.call('GET', '/api/state')).body.server, null);
  assert.ok(!/token-secret|PRIVATE|root-password/.test(text + state.text + JSON.stringify(c.logs)));
});

test('a token that can do too much is reported', async (t) => {
  const c = await connected(t);
  c.pve.answers['GET /access/permissions'] = { '/': { 'VM.Audit': 1, 'VM.Allocate': 1 } };
  const { body: seen } = await c.api('POST', '/api/server/probe', c.place);
  const { body } = await c.api('POST', '/api/server', { ...c.place, certificate: seen.certificate.fingerprint, hostKey: seen.hostKey, password: 'root-password' });
  assert.match(body.warnings[0], /VM.Allocate on \//);
});

test('a viewer looks and changes nothing', async (t) => {
  const c = await withServer(t);
  await c.api('POST', '/api/users', { name: 'eve', password: PASSWORD, role: 'viewer' });
  const cookie = await c.signIn('eve');
  const open = ['/api/overview', '/api/apps/:vmid', '/api/apps/:vmid/history', '/api/operations', '/api/operations/:id', '/api/live', '/api/usage', '/api/storage', '/api/state', '/api/health', '/api/version', '/api/docker/:host/:name'];
  for (const r of c.app.routes) {
    if (r.method === 'GET') assert.equal(open.includes(r.path), r.role !== 'admin', r.path);
    else assert.ok(r.role === 'admin' || /^\/api\/(setup|login|logout|account\/)/.test(r.path), r.path);
  }
  assert.equal((await c.call('GET', '/api/overview', { cookie })).status, 200);
  assert.equal((await c.call('POST', '/api/apps/9901/power', { cookie, body: { action: 'reboot' } })).status, 403);
  assert.equal((await c.call('GET', '/api/apps/9901/variables', { cookie })).status, 403);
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
  assert.deepEqual([seen.latest, seen.available, seen.notes, seen.program, asked], ['1.0.1', true, 'Fixes', { version: '1.0.0', state: 'current', error: null }, 1]);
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
  assert.equal((await c.api('POST', '/api/apps/9901/power', { action: 'reboot' })).status, 200);
  assert.equal((await c.api('POST', '/api/apps/202/power', { action: 'stop' })).status, 409);
  c.answers.apps = () => ({ apps: [{ vmid: 9901, name: 'lab', image: 'x', tag: '1', digest: DIGEST, operation: { id: ID, outcome: null } }] });
  assert.equal((await c.api('POST', '/api/apps/9901/power', { action: 'reboot' })).status, 409);
  assert.equal(c.pve.seen.filter((r) => r.method === 'POST').length, 1);
});

test('changes reach the host with the ID of the page and never through a command line', async (t) => {
  const c = await withServer(t);
  const { id, vmid, ...rest } = NEW;
  assert.deepEqual((await c.api('POST', '/api/apps', NEW)).body, { operation: ID });
  assert.deepEqual(c.got.find(([v]) => v === 'create'), ['create', ['9910', ID], rest]);
  const change = { revision: 'r', set: { A: 'hunter22' }, remove: [] };
  assert.equal((await c.api('POST', '/api/apps/9901/variables', { id: ID, ...change })).status, 200);
  assert.deepEqual(c.got.find(([v]) => v === 'set-variables'), ['set-variables', ['9901', ID], change]);
  assert.equal((await c.api('POST', '/api/apps/9901/variables', { ...change })).status, 400);
  assert.ok(!JSON.stringify([c.logs, c.ssh.state.commands]).includes('hunter22'));
});

test('going back asks for the name of the app', async (t) => {
  const c = await withServer(t);
  const volid = 'pbs:backup/ct/9901/2026-12-23T21:41:40Z';
  assert.equal((await c.api('POST', '/api/apps/9901/rollback', { id: ID, volid, confirm: 'yes' })).status, 400);
  assert.ok(!c.got.some(([v]) => v === 'rollback'));
  assert.equal((await c.api('POST', '/api/apps/9901/rollback', { id: ID, volid, confirm: 'lab' })).status, 200);
  assert.deepEqual(c.got.find(([v]) => v === 'rollback')[1], ['9901', volid, ID]);
});

test('deleting asks for the name of an app that is off', async (t) => {
  const c = await withServer(t);
  assert.equal((await c.api('POST', '/api/apps/9901/delete', { id: ID, confirm: 'yes' })).status, 400);
  assert.equal((await c.api('POST', '/api/apps/77777/delete', { id: ID, confirm: 'lab' })).status, 404);
  assert.match((await c.api('POST', '/api/apps/9901/delete', { id: ID, uid: 'before', confirm: 'lab' })).body.error, /another app/);
  assert.equal((await c.api('GET', '/api/apps/9901')).body.uid, 'u1');
  const answer = await c.api('POST', '/api/apps/9901/delete', { id: ID, uid: 'u1', confirm: 'lab' });
  assert.equal(answer.status, 409, 'it is on');
  assert.ok(!c.got.some(([v]) => v === 'delete'));
  c.lab.running = false;
  assert.equal((await c.api('POST', '/api/apps/9901/delete', { id: ID, uid: 'u1', confirm: 'lab' })).status, 200);
  assert.deepEqual(c.got.find(([v]) => v === 'delete'), ['delete', ['9901', ID], { name: 'lab', uid: 'u1' }]);
});

test('reading for the forms', async (t) => {
  const c = await withServer(t);
  assert.deepEqual((await c.api('GET', '/api/options')).body, {
    storages: [{ name: 'hdd2', type: 'lvmthin', free: 9, apps: true, backups: false }, { name: 'pbs', type: 'pbs', free: 9, apps: false, backups: true }],
    bridges: ['vmbr0', 'vmbr1'], nextVmid: 9902, gateway: '192.0.2.1', prefix: 24,
  });
  assert.deepEqual((await c.api('GET', '/api/apps/9901/tags')).body, { tags: ['2.0', '1.5', '1.0', '1'] });
  assert.equal((await c.api('GET', '/api/apps/9901/check?tag=2')).body.update, true);
  assert.equal((await c.api('GET', '/api/image?image=docker.io%2Fx%2Fnew&tag=1')).status, 200);
  assert.equal((await c.api('GET', '/api/image?image=a%20b&tag=1')).status, 400);
  assert.equal((await c.api('GET', `/api/operations/${ID}?from=1`)).body.events.length, 1);
  assert.equal((await c.api('GET', '/api/apps/9901%2F..%2F202/variables')).status, 400);
});

test('versions are looked up when asked', async (t) => {
  const c = await withServer(t);
  assert.deepEqual((await c.api('POST', '/api/versions/check', {})).body.checked, [{ vmid: 9901, error: null }]);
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
  const second = await start(t, { dir: c.dir, extend: (app, parts) => { again = makeConsole(app, { ...parts, tick: 20 }); }, server: () => again?.server() ?? null });
  t.after(() => again.close());
  const cookie = await second.signIn();
  assert.equal((await second.call('GET', '/api/overview', { cookie })).body.server.name, 'pve1');
});

test('an app without an image is managed, but never looked up in a registry', async (t) => {
  const c = await withServer(t);
  const { image, tag, digest, ...plain } = c.answers.apps().apps[0];
  c.answers.apps = () => ({ apps: [{ ...plain, image: null, tag: null, digest: null }], only: null });
  const body = { image: null, backup_storage: 'pbs', health: { type: 'running' } };
  const answer = await c.api('POST', '/api/apps/9901/enroll', body);
  assert.equal(answer.status, 200);
  assert.deepEqual([answer.body.listed, answer.body.image, answer.body.update], [true, null, null]);
  assert.deepEqual(c.got.find(([verb]) => verb === 'enroll'), ['enroll', ['9901'], body]);
  assert.equal((await c.api('GET', '/api/apps/9901/tags')).status, 409);
  assert.deepEqual((await c.api('POST', '/api/versions/check', {})).body, { checked: [] });
  assert.deepEqual(c.got.filter(([verb]) => verb === 'tags' || verb === 'check'), []);
  assert.equal((await c.api('POST', '/api/apps/9901/power', { action: 'reboot' })).status, 200);
  const update = { id: ID, vmid: 9901, tag: '2', digest: DIGEST };
  assert.equal((await c.api('POST', '/api/queue', { items: [{ ...update, id: 'bbbbbbbbbb', vmid: 9902 }, update] })).status, 409);
  assert.deepEqual(c.got.filter(([verb]) => verb === 'update'), []); // the good one does not start alone either
});

test('listing an app again forgets the update that was found before', async (t) => {
  const c = await withServer(t);
  c.answers.tags = () => ({ tags: ['1', '2'] });
  await c.api('POST', '/api/versions/check', {});
  assert.equal((await c.api('GET', '/api/apps/9901')).body.update.tag, '2');
  const answer = await c.api('POST', '/api/apps/9901/enroll', {});
  assert.deepEqual([answer.body.update, answer.body.checkedAt], [null, null]);
});

test('what a container is comes from the host, with the newest versions first', async (t) => {
  const c = await withServer(t, { search: async (q) => [{ name: `docker.io/${q}/app`, description: '', official: false }] });
  c.answers.identify = (vmid, image = null, tag = null) => ({ vmid: Number(vmid), image, tag, tags: ['1.9', 'latest', '1.10'] });
  assert.deepEqual((await c.api('GET', '/api/candidates/9901')).body, { vmid: 9901, image: null, tag: null, tags: ['1.10', '1.9', 'latest'] });
  await c.api('GET', '/api/candidates/9901?image=docker.io%2Fx%2Fapp&tag=1.9');
  assert.deepEqual(c.got.filter(([v]) => v === 'identify').map(([, args]) => args), [['9901'], ['9901', 'docker.io/x/app', '1.9']]);
  for (const bad of ['?tag=1', '?image=a%20b', '?image=x/y&tag=-1']) assert.equal((await c.api('GET', `/api/candidates/9901${bad}`)).status, 400, bad);
  c.answers.compare = (vmid, image, digest) => ({ vmid: Number(vmid), image, digest, files: 5, changed: 0, names: [] });
  const digest = `sha256:${'a'.repeat(64)}`;
  assert.equal((await c.api('GET', `/api/candidates/9901/compare?image=docker.io/x/app&digest=${digest}`)).body.files, 5);
  assert.deepEqual(c.got.find(([v]) => v === 'compare')[1], ['9901', 'docker.io/x/app', digest]);
  for (const bad of ['', '?image=docker.io/x/app', `?digest=${digest}`, '?image=docker.io/x/app&digest=1.9']) assert.equal((await c.api('GET', `/api/candidates/9901/compare${bad}`)).status, 400, bad);
  c.answers.find = (vmid, image) => ({ vmid: Number(vmid), image, tag: '1.9' });
  assert.equal((await c.api('GET', '/api/candidates/9901/version?image=docker.io/x/app')).body.tag, '1.9');
  assert.equal((await c.api('GET', '/api/candidates/9901/version')).status, 400);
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
  assert.ok(body.sources.proxmox.error && body.sources.host.error);
  assert.equal(body.apps.length, 1);
});

test('a server that answers slowly is not shown as disconnected', async (t) => {
  const c = await withServer(t);
  assert.equal((await c.api('GET', '/api/server')).body.connected, true);
  const [answer] = c.pve.server.listeners('request');
  c.pve.server.removeAllListeners('request');
  let wait = 60000; // longer than the page waits
  c.pve.server.on('request', (req, res) => { setTimeout(answer, wait, req, res).unref(); });
  await new Promise((done) => setTimeout(done, 4100)); // until the last reading is no longer used
  assert.equal((await c.api('GET', '/api/server')).body.connected, true);
  assert.equal((await c.api('GET', '/api/state')).body.server.connected, true, 'both say the same');
  wait = 0;
  await c.pve.close();
  await new Promise((done) => setTimeout(done, 300));
  assert.equal((await c.api('GET', '/api/server')).body.connected, false);
  assert.equal((await c.api('GET', '/api/state')).body.server.connected, false);
});
