import test from 'node:test';
import assert from 'node:assert/strict';
import { makeConsole } from '../console.js';
import { fakeDocker } from './fake-docker.js';
import { fakePve, fakeSsh } from './fakes.js';
import { PASSWORD, start } from './helper.js';

const [A, B] = ['aaaaaaaaaa', 'bbbbbbbbbb'];
const sha = (c) => `sha256:${c.repeat(64)}`;
const id = (n) => String(n).repeat(64).slice(0, 64);
const REVISION = 'e'.repeat(64);
const listed = (n, name) => ({ Id: id(n), Names: [`/${name}`], Image: 'a/web:1.2.3', ImageID: sha('1'), State: 'running', Status: 'Up', Labels: { 'com.docker.compose.project': 'tools', 'com.docker.compose.service': name }, Ports: [] });
const inspected = (n, name) => ({ Id: id(n), Name: `/${name}`, State: { Running: true, StartedAt: '2026-12-24T19:00:00Z' }, Config: {}, Mounts: [], NetworkSettings: { Networks: {} } });
const WANTED = { id: A, tag: '1.2.4', digest: sha('4'), revision: REVISION, accept: { outside: ['/srv/films'], changed: [] } };
async function until(check) {
  for (let i = 0; i < 300; i += 1) { if (await check()) return; await new Promise((done) => setTimeout(done, 10)); }
  assert.fail('it never happened');
}

// The program of a Docker host: one operation goes as far as the test takes it.
function program() {
  const p = { ops: new Map(), asked: [], wake: new Set() };
  const show = ({ events, ...op }) => op;
  const line = (v) => `${JSON.stringify(v)}\n`;
  const act = {
    update: ([op], input) => {
      p.ops.set(op, p.ops.get(op) ?? { id: op, kind: 'update', name: input.name, tag: input.tag, created: '2026-12-25T10:00:00Z', step: 'new', outcome: null, detail: '', kept: [], containers: [], events: [] });
      return { operation: op };
    },
    rollback: ([op], input) => { act.update([op], { ...input, tag: '1.2.2' }); p.ops.get(op).kind = 'rollback'; return { operation: op }; },
    status: ([op]) => (p.ops.has(op) ? show(p.ops.get(op)) : { error: 'There is no such operation.' }),
    events: ([op, from]) => ({ events: p.ops.get(op).events.slice(from - 1) }),
    operations: () => ({ operations: p.listed ?? [...p.ops.values()].map(show) }),
    power: () => ({ ok: true }),
    recover: () => ({ operations: [...p.ops.values()].filter((o) => !o.outcome).map(show) }),
    saves: () => ({ saves: [{ id: B, time: '', tag: '1.2.2', digest: null, bytes: 5 }], kept: [] }),
    'review-save': ([name, save]) => ({ name, to: { save }, problems: [] }),
  };
  p.commands = (text, input, channel) => {
    if (text.includes('from=')) return 'from 192.0.2.6\n';
    if (text.includes('find_spec')) return p.able ?? 'yes\n';
    const words = [...text.matchAll(/'([^']*)'/g)].map((m) => m[1]);
    if (words[0] !== 'python3') return words[0] === 'sh' ? '' : '1\n';
    const [verb, ...args] = words.slice(3);
    p.asked.push([verb, ...args].join(' '));
    if (verb !== 'follow') return line(act[verb](args, input ? JSON.parse(input) : undefined));
    let next = Number(args[1]);
    const send = () => {
      const op = p.ops.get(args[0]);
      for (const e of op.events.slice(next - 1)) { channel.write(line(e)); next = e.n + 1; }
      if (op.outcome) { p.wake.delete(send); channel.exit(0); channel.end(); }
    };
    p.wake.add(send);
    channel.on('close', () => p.wake.delete(send));
    send();
    return null;
  };
  p.step = (op, step, more = {}) => {
    const it = Object.assign(p.ops.get(op), { step }, more);
    it.events.push({ n: it.events.length + 1, t: '', step, kind: more.outcome ? 'end' : 'step', text: step });
    for (const send of [...p.wake]) send();
  };
  return p;
}

async function setup(t, more = {}) {
  const p = program();
  const fake = await fakeDocker(t, {
    'GET /containers/json': [listed(1, 'web'), listed(2, 'worker'), listed(3, 'other')], [`GET /images/${sha('1')}/json`]: { RepoDigests: [`a/web@${sha('1')}`] },
    ...Object.fromEntries(['web', 'worker', 'other'].map((n, i) => [`GET /containers/${n}/json`, inspected(i + 1, n)])),
    ...Object.fromEntries([1, 2, 3].flatMap((n) => [[`GET /containers/${id(n)}/stats`, {}], [`POST /containers/${id(n)}/stop`, null]])),
  }, { commands: p.commands });
  const open = async (dir) => {
    let parts;
    const c = await start(t, { dir, log: () => {}, extend: (app, given) => { parts = makeConsole(app, { ...given, tick: 20, docker: { hosts: { nameOf: async () => 'services' }, apps: { me: 'nobody' }, ...more } }); }, docker: () => parts.docker() });
    let closed = false;
    const close = () => { if (!closed) parts.close(); closed = true; };
    t.after(close);
    const cookie = dir ? await c.signIn() : await c.setup();
    return { ...c, close, cookie, api: (method, url, body) => c.call(method, url, { body, cookie }) };
  };
  const c = await open();
  const place = { address: '127.0.0.1', port: fake.ssh.port };
  const { body: offer } = await c.api('POST', '/api/docker/hosts/probe', place);
  fake.ssh.state.allowed = offer.publicKey;
  assert.equal((await c.api('POST', '/api/docker/hosts', { ...place, name: 'services', hostKey: offer.hostKey, publicKey: offer.publicKey })).status, 200);
  return { p, c, open, fake };
}

async function page(c, t) {
  const stop = new AbortController();
  t.after(() => stop.abort());
  const live = await fetch(`${c.base}/api/live`, { headers: { cookie: c.cookie }, signal: stop.signal });
  const got = [];
  (async () => {
    let rest = '';
    for await (const part of live.body) {
      const all = (rest + Buffer.from(part)).split('\n\n');
      rest = all.pop();
      for (const one of all) { const [, type, data] = /^event: (\w+)\ndata: (.*)$/s.exec(one) ?? []; if (type) got.push([type, JSON.parse(data)]); }
    }
  })().catch(() => {});
  return { got, logs: () => got.filter(([type]) => type === 'log').map(([, d]) => d.event.n), last: () => got.filter(([type]) => type === 'operation').at(-1)?.[1] };
}

test('an update is followed to its end, once, across a lost connection', async (t) => {
  const { p, c, fake } = await setup(t);
  const seen = await page(c, t);
  for (let i = 0; i < 2; i += 1) assert.deepEqual((await c.api('POST', '/api/docker/services/web/update', WANTED)).body, { operation: A });
  p.step(A, 'checking');
  p.step(A, 'stopping', { containers: ['web', 'worker'] });
  await until(() => seen.last()?.containers.length === 2);
  assert.deepEqual([seen.last().kind, seen.last().app, seen.last().vmid], ['docker-update', { host: 'services', name: 'web' }, null]);
  const { body } = await c.api('GET', '/api/overview');
  assert.deepEqual(body.docker.map((a) => [a.name, a.operation?.id ?? null]), [['other', null], ['web', A], ['worker', A]]);
  for (const name of ['web', 'worker']) assert.equal((await c.api('POST', `/api/docker/services/${name}/power`, { action: 'stop' })).status, 409);
  assert.equal((await c.api('POST', '/api/docker/services/other/power', { action: 'stop' })).status, 200);
  assert.equal((await c.api('DELETE', '/api/docker/hosts/services')).status, 409);
  for (const one of fake.ssh.state.connections) one.end();
  p.step(A, 'saving');
  p.step(A, 'tidying', { outcome: 'updated', detail: 'web runs 1.2.4.' });
  await until(() => seen.last().outcome === 'updated');
  assert.deepEqual(seen.logs(), [1, 2, 3, 4]);
  await until(async () => (await c.api('GET', '/api/overview')).body.docker.every((a) => a.operation === null));
});

test('a console that starts again finds the operation', async (t) => {
  const { p, c, open } = await setup(t);
  await c.api('POST', '/api/docker/services/web/update', WANTED);
  p.step(A, 'checking');
  c.close();
  const again = await open(c.dir);
  const seen = await page(again, t);
  await until(() => seen.last()?.id === A);
  p.step(A, 'tidying', { outcome: 'rolled-back' });
  await until(() => seen.last().outcome === 'rolled-back');
  assert.deepEqual(seen.logs(), [1, 2]);
});

test('operations of a Docker host, without a Proxmox server', async (t) => {
  const { p, c } = await setup(t);
  p.commands("'python3' '-I' 'run.py' 'update' 'aaaaaaaaaa'", '{"name": "web", "tag": "1.2.4"}');
  p.step(A, 'tidying', { outcome: 'updated' });
  const { status, body } = await c.api('GET', '/api/operations');
  assert.deepEqual([status, body.operations.map((o) => [o.id, o.kind]), body.sources], [200, [[A, 'docker-update']], { proxmox: {}, docker: {} }]);
  const one = await c.api('GET', `/api/operations/${A}?from=1`);
  assert.deepEqual([one.body.app, one.body.events.length], [{ host: 'services', name: 'web' }, 1]);
  assert.equal((await c.api('GET', `/api/operations/${B}`)).status, 404, 'nobody knows it');
  p.listed = []; // it is older than the ones in the list
  assert.equal((await c.api('GET', `/api/operations/${A}`)).body.outcome, 'updated');
});

test('a server that does not answer neither delays nor hides the others', async (t) => {
  const { p, c } = await setup(t, { patience: 100 });
  let silent = false;
  const pve = await fakePve(t, c.dir, { 'GET /nodes': [{ node: 'pve1' }], 'GET /access/permissions': {} });
  const ssh = await fakeSsh(t, { open: true, command: (command, _input, _channel, state) => {
    if (command.startsWith('sh -c') && !command.includes('install.sh')) return '';
    if (!command.startsWith('sh -c')) return silent ? null : '{"apps": [], "operations": []}\n';
    state.allowed = /ssh-ed25519 \S+/.exec(command)[0];
    return '{"token": "oci-console@pve!console=token-secret"}\n';
  } });
  const place = { url: pve.url, host: '127.0.0.1', port: ssh.port };
  const { body: seen } = await c.api('POST', '/api/servers/probe', place);
  assert.equal((await c.api('POST', '/api/servers', { ...place, certificate: seen.certificate.fingerprint, hostKey: seen.hostKey, publicKey: seen.publicKey })).status, 200);
  silent = true; // from here on it takes every question and never answers
  await c.api('POST', '/api/docker/services/web/update', WANTED);
  p.step(A, 'tidying', { outcome: 'updated' });
  const started = Date.now();
  const list = await c.api('GET', '/api/operations');
  assert.deepEqual([list.status, list.body.operations.map((o) => o.id)], [200, [A]]);
  assert.match(list.body.sources.proxmox.pve1, /taking too long/);
  assert.equal((await c.api('GET', `/api/operations/${A}`)).body.outcome, 'updated');
  const unknown = await c.api('GET', `/api/operations/${B}`);
  assert.deepEqual([unknown.status, /Proxmox server is taking too long/.test(unknown.text)], [503, true]);
  assert.ok(Date.now() - started < 2000);
});

test('going back asks for the name', async (t) => {
  const { p, c } = await setup(t);
  assert.deepEqual((await c.api('GET', '/api/docker/services/web/saves')).body.saves.map((s) => s.tag), ['1.2.2']);
  assert.deepEqual((await c.api('GET', `/api/docker/services/web/review?save=${B}`)).body, { host: 'services', name: 'web', to: { save: B }, problems: [] });
  const body = { id: A, save: B, confirm: 'web', revision: REVISION, accept: { outside: [], changed: [] } };
  assert.equal((await c.api('POST', '/api/docker/services/web/rollback', { ...body, confirm: 'Web' })).status, 400);
  assert.ok(!p.asked.some((a) => a.startsWith('rollback')));
  assert.deepEqual((await c.api('POST', '/api/docker/services/web/rollback', body)).body, { operation: A });
  assert.equal(p.ops.get(A).kind, 'rollback');
});

test('requests that are not valid, and people who may not', async (t) => {
  const { p, c } = await setup(t);
  const url = '/api/docker/services/web/update';
  for (const bad of [{ id: 'x' }, { tag: 'a b' }, { digest: 'x' }, { revision: '' }, { accept: undefined }, { accept: { outside: '/a', changed: [] } }, { accept: { outside: [1], changed: [] } }]) {
    assert.equal((await c.api('POST', url, { ...WANTED, ...bad })).status, 400, JSON.stringify(bad));
  }
  await c.api('POST', '/api/users', { name: 'eve', password: PASSWORD, role: 'viewer' });
  const cookie = await c.signIn('eve');
  for (const [method, path] of [['POST', url], ['POST', '/api/docker/services/web/rollback'], ['GET', '/api/docker/services/web/saves'], ['GET', `/api/docker/services/web/review?save=${B}`]]) {
    assert.equal((await c.call(method, path, { cookie, body: WANTED })).status, 403);
  }
  assert.deepEqual([...p.ops.keys()], []);
});
