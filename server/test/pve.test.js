import test from 'node:test';
import assert from 'node:assert/strict';
import { certificateOf, extraPermissions, makePve, parseUrl } from '../pve.js';
import { fakePve } from './fakes.js';
import { folder } from './helper.js';

const TOKEN = 'oci-console@pve!console=11111111-2222-3333-4444-555555555555';

test('reads with the token once the certificate is the confirmed one', async (t) => {
  const fake = await fakePve(t, folder(t), { 'GET /nodes/localhost/status': { cpu: 0.1 } });
  const { fingerprint } = await certificateOf(fake.url);
  assert.match(fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.equal(fake.seen.length, 0);
  const pve = makePve({ url: fake.url, token: TOKEN, fingerprint });
  assert.deepEqual(await pve.get('/nodes/localhost/status', { a: '1 2' }), { cpu: 0.1 });
  assert.deepEqual([fake.seen[0].auth, fake.seen[0].query], [`PVEAPIToken=${TOKEN}`, { a: '1 2' }]);
});

test('a changed certificate is refused before the token is sent', async (t) => {
  const dir = folder(t);
  const first = await fakePve(t, dir, { 'GET /version': {} });
  const { fingerprint } = await certificateOf(first.url);
  await first.close();
  const second = await fakePve(t, dir, { 'GET /version': {} }, first.port, 'b');
  await assert.rejects(makePve({ url: first.url, token: TOKEN, fingerprint }).get('/version'), /certificate/);
  assert.equal(second.seen.length, 0);
});

test('the only changes it can ask for are power and a console', async (t) => {
  const fake = await fakePve(t, folder(t), { 'POST /nodes/localhost/lxc/9901/status/start': 'UPID', 'GET /cluster/status': [{ type: 'cluster', name: 'c' }, { type: 'node', name: 'other', local: 0 }, { type: 'node', name: 'lab', local: 1 }], 'POST /nodes/lab/lxc/9901/termproxy': { port: 5900 } });
  const { fingerprint } = await certificateOf(fake.url);
  const pve = makePve({ url: fake.url, token: TOKEN, fingerprint });
  assert.equal(await pve.power(9901, 'start'), 'UPID');
  assert.equal((await pve.termproxy(9901)).port, 5900);
  fake.answers['GET /cluster/status'] = [{ type: 'node', name: 'a/../b', local: 1 }];
  await assert.rejects(pve.termproxy(9901), /name of its node/);
  assert.throws(() => pve.power(9901, 'suspend'));
  assert.throws(() => pve.power('9901/../202', 'stop'));
  assert.deepEqual(Object.keys(pve).filter((k) => /post|put|delete|request/i.test(k)), []);
});

test('errors say what to do and never carry the token', async (t) => {
  const fake = await fakePve(t, folder(t), { 'GET /a': { status: 401, message: 'no' }, 'GET /b': { status: 403, message: 'Permission check failed' }, 'GET /c': { status: 500, message: 'boom' } });
  const { fingerprint } = await certificateOf(fake.url);
  const pve = makePve({ url: fake.url, token: TOKEN, fingerprint });
  for (const [path, words] of [['/a', /token/], ['/b', /Permission check failed/], ['/c', /boom/]]) {
    await assert.rejects(pve.get(path), (e) => words.test(e.message) && !e.message.includes('1111') && e.status === 502);
  }
  await fake.close();
  await assert.rejects(pve.get('/a'), (e) => e.status === 503 && /does not answer/.test(e.message));
});

test('a token with more permissions than needed is noticed', () => {
  const fine = { '/': { 'VM.Audit': 1, 'Datastore.Audit': 1, 'Sys.Audit': 1, 'SDN.Audit': 1 }, '/vms/9901': { 'VM.PowerMgmt': 1, 'VM.Console': 1, 'VM.Audit': 1 } };
  assert.deepEqual(extraPermissions(fine), []);
  assert.deepEqual(extraPermissions({ ...fine, '/': { ...fine['/'], 'VM.PowerMgmt': 1 }, '/vms/9901': { 'VM.Allocate': 1 } }), ['VM.PowerMgmt on /', 'VM.Allocate on /vms/9901']);
});

test('an address may be short and gets the usual port', () => {
  assert.equal(parseUrl('192.0.2.5'), 'https://192.0.2.5:8006');
  assert.equal(parseUrl('https://docker.lan/x', 9443), 'https://docker.lan:9443');
  for (const bad of ['http://192.0.2.5', 'https://a:b@c', 'a b']) assert.throws(() => parseUrl(bad), (e) => e.status === 400);
});

// Proxmox hangs up after 5 s without use, sometimes just as the next request leaves.
test('a connection that the server closes when it is used again is not a failure', async (t) => {
  const fake = await fakePve(t, folder(t), { 'GET /version': { version: '9' }, 'POST /nodes/localhost/lxc/9901/status/start': 'UPID' });
  const orders = [];
  const used = new WeakSet();
  const [answer] = fake.server.listeners('request');
  fake.server.removeAllListeners('request');
  fake.server.on('request', (req, res) => {
    if (req.method === 'POST') orders.push(req.url);
    if (used.has(req.socket)) return req.socket.destroy();
    used.add(req.socket);
    return answer(req, res);
  });
  const { fingerprint } = await certificateOf(fake.url);
  const pve = makePve({ url: fake.url, token: TOKEN, fingerprint });
  t.after(() => pve.close());
  for (let i = 0; i < 3; i++) assert.deepEqual(await pve.get('/version'), { version: '9' });
  await assert.rejects(pve.power(9901, 'start'), /does not answer/); // it may have been carried out: only a person repeats it
  assert.equal(orders.length, 1);
});

test('a connection without use is left soon, but a slow answer is waited for', async (t) => {
  const fake = await fakePve(t, folder(t), { 'GET /version': 1 });
  const sockets = new Set();
  const [answer] = fake.server.listeners('request');
  fake.server.removeAllListeners('request');
  fake.server.on('request', (req, res) => { sockets.add(req.socket); setTimeout(answer, 300, req, res); });
  const { fingerprint } = await certificateOf(fake.url);
  const pve = makePve({ url: fake.url, token: TOKEN, fingerprint, idle: 100 });
  t.after(() => pve.close());
  assert.equal(await pve.get('/version'), 1);
  assert.equal(await pve.get('/version'), 1);
  assert.equal(sockets.size, 1);
  await new Promise((done) => setTimeout(done, 400));
  assert.equal(await pve.get('/version'), 1);
  assert.equal(sockets.size, 2);
});
