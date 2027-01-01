import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { makeDockerLink } from '../docker/link.js';
import { connect, execute, newKey, quote } from '../ssh.js';
import { fakeDocker, linkedDocker } from './fake-docker.js';

const later = (ms) => new Promise((done) => setTimeout(done, ms));

test('every argument is quoted, and a line break is refused', () => {
  assert.equal(quote(['a b', "it's", '$(id)', '']), "'a b' 'it'\\''s' '$(id)' ''");
  for (const bad of ['a\0b', 'a\nb', 'a\rb']) assert.throws(() => quote([bad]), (e) => e.status === 400);
});

test('requests at once share the connection and each gets its own answer', async (t) => {
  const { link, ssh, seen } = await linkedDocker(t, {
    'GET /containers/json': [{ Id: 'a' }], 'GET /containers/a/json': { n: 'a' }, 'GET /containers/b/json': async () => { await later(30); return { n: 'b' }; },
  });
  assert.deepEqual(await Promise.all([link.api('GET', '/containers/json', { query: { all: true } }), link.api('GET', '/containers/b/json'), link.api('GET', '/containers/a/json')]), [[{ Id: 'a' }], { n: 'b' }, { n: 'a' }]);
  assert.ok(seen.includes('GET /containers/json?all=true'));
  assert.equal(ssh.state.connections.size, 1);
});

test('many requests at once on a connection are not taken for a leak', async (t) => {
  const { where } = await fakeDocker(t, {}, { commands: () => 'ok' });
  const warnings = [];
  const note = (w) => warnings.push(w.name);
  process.on('warning', note);
  t.after(() => process.off('warning', note));
  const client = await connect({ ...where, host: where.address });
  t.after(() => client.end());
  const before = client.listenerCount('close');
  await Promise.all(Array.from({ length: 30 }, () => execute(client, 'x', '')));
  assert.deepEqual(warnings, []);
  assert.equal(client.listenerCount('close'), before);
});

test('a body is sent as JSON and an empty answer is null', async (t) => {
  let got;
  const { link } = await linkedDocker(t, { 'POST /x': (_url, body) => { got = body; return null; } });
  assert.equal(await link.api('POST', '/x', { body: { a: 1 } }), null);
  assert.equal(got, '{"a":1}');
});

test('Docker\'s own errors keep their meaning', async (t) => {
  const { link } = await linkedDocker(t, { 'GET /busy': { status: 409, message: 'is restarting' }, 'GET /bad': { status: 500, message: 'boom' }, 'GET /words': Buffer.from('not json') });
  // Docker's words may repeat a variable: they go apart, for whoever may read them.
  for (const [path, status, said] of [['/none', 404, 'No such container'], ['/busy', 409, 'is restarting'], ['/bad', 502, 'boom']]) {
    await assert.rejects(link.api('GET', path), (e) => e.status === status && e.said === said && !e.message.includes(said));
  }
  await assert.rejects(link.api('GET', '/words'), (e) => e.status === 502);
});

test('a lost connection is a 503 and the next request signs in again', async (t) => {
  const { link, ssh } = await linkedDocker(t, { 'GET /slow': async () => { await later(5000); }, 'GET /ok': 1 });
  for (const signedIn of [false, true]) {
    if (signedIn) await link.api('GET', '/ok');
    const lost = assert.rejects(link.api('GET', '/slow'), (e) => e.status === 503 && !/too long/.test(e.message));
    await later(150);
    for (const c of ssh.state.connections) c.end();
    await lost;
  }
  assert.equal(await link.api('GET', '/ok'), 1);
});

test('bytes arrive as they are, in pieces, without what stderr says', async (t) => {
  const bytes = Buffer.from([0, 255, 254, 195, 40, 10, 13, 128]);
  const { link } = await linkedDocker(t, { 'GET /raw': async (_url, _body, res) => {
    res.writeHead(200);
    for (const byte of bytes) { res.write(Buffer.from([byte])); await later(3); }
    res.end();
  } });
  assert.deepEqual(await link.api('GET', '/raw', { raw: true }), bytes);
});

test('a request past its time ends, and the connection still works', async (t) => {
  const { link, ssh } = await linkedDocker(t, { 'GET /slow': async () => { await later(3000); }, 'GET /ok': 1 });
  await assert.rejects(link.api('GET', '/slow', { timeout: 100 }), (e) => e.status === 503 && /too long/.test(e.message));
  assert.equal(await link.api('GET', '/ok'), 1);
  assert.equal(ssh.state.connections.size, 1);
});

test('run gives the code and the output of a command', async (t) => {
  const { link, ssh } = await linkedDocker(t, {}, { commands: (text, input) => `${text}|${input}` });
  assert.deepEqual(await link.run(['cat', '/a b'], { input: 'hello' }), { code: 0, out: "'cat' '/a b'|hello" });
  assert.deepEqual(ssh.state.commands, ["'cat' '/a b'"]);
});

test('a few channels serve every request, and one that ended is replaced', async (t) => {
  const { link, ssh } = await linkedDocker(t, { 'GET /ok': 1 });
  for (let i = 0; i < 6; i++) await link.api('GET', '/ok');
  assert.equal(ssh.state.commands.length, 1);
  await Promise.all(Array.from({ length: 20 }, () => link.api('GET', '/ok')));
  assert.ok(ssh.state.commands.length <= 4);
  for (const cut of ssh.state.channels) cut.end();
  assert.equal(await link.api('GET', '/ok'), 1);
});

test('a closed link does not sign in again', async (t) => {
  const { link } = await linkedDocker(t, { 'GET /ok': 1 });
  link.close();
  await assert.rejects(link.api('GET', '/ok'), (e) => e.status === 503);
});

test('a channel the host refuses leaves nothing behind on the connection', async () => {
  const client = Object.assign(new EventEmitter(), { exec: (_command, done) => setImmediate(done, new Error('no')), end() {} });
  const link = makeDockerLink({ address: 'x', sign: async () => client });
  for (let i = 0; i < 5; i++) await assert.rejects(link.api('GET', '/x'), (e) => e.status === 503);
  assert.ok(client.listenerCount('close') <= 1 && client.listenerCount('end') <= 1);
  link.close();
});

test('what the other side says on closing SSH is not repeated', async () => {
  const net = await import('node:net');
  const server = net.createServer((s) => s.end('SECRET=hunter22\r\n')).listen(0, '127.0.0.1');
  await new Promise((done) => server.once('listening', done));
  const link = makeDockerLink({ address: '127.0.0.1', port: server.address().port, key: newKey().private, fingerprint: 'x' });
  await assert.rejects(link.api('GET', '/x'), (e) => e.status === 503 && !e.message.includes('hunter22'));
  link.close();
  server.close();
});
