import assert from 'node:assert/strict';
import https from 'node:https';
import net from 'node:net';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket, { WebSocketServer } from 'ws';
import { certificateOf, makePve } from '../pve.js';
import { attachConsole } from '../term.js';
import { certificate } from './fakes.js';
import { PASSWORD, folder, start } from './helper.js';

const TOKEN = 'oci-console@pve!console=11111111-secret-token';
const TICKET = 'PVEVNC:secret-ticket+/==';

async function until(check, what) {
  for (const end = Date.now() + 5000; Date.now() < end; await sleep(5)) if (check()) return;
  assert.fail(`never happened: ${what}`);
}

// Proxmox over HTTPS: termproxy, and the terminal behind vncwebsocket.
async function fakeProxmox(t, dir, { name = 'a', port = 0, answer = 'OK', termproxy, upgrade } = {}) {
  const pve = { requests: [], frames: [], consoles: [], sockets: new Set(), received: 0 };
  const wss = new WebSocketServer({ noServer: true });
  const server = https.createServer(certificate(dir, name), async (req, res) => {
    if (req.url === '/api2/json/cluster/status') return res.end(JSON.stringify({ data: [{ type: 'node', name: 'other', local: 0 }, { type: 'node', name: 'lab', local: 1 }] }));
    pve.requests.push({ method: req.method, url: req.url, headers: req.headers });
    if (termproxy) await termproxy();
    return res.end(JSON.stringify({ data: { user: 'oci-console@pve!console', ticket: TICKET, port: 5900 } }));
  });
  server.on('connection', (s) => { pve.sockets.add(s); s.on('close', () => pve.sockets.delete(s)); });
  server.on('secureConnection', (s) => { s.on('data', (d) => { pve.received += d.length; }); s.on('error', () => {}); });
  server.on('tlsClientError', () => {});
  server.on('upgrade', (req, socket, head) => {
    pve.requests.push({ method: 'UPGRADE', url: req.url, headers: req.headers });
    if (upgrade) return upgrade(socket);
    wss.handleUpgrade(req, socket, head, (ws) => {
      pve.consoles.push(ws);
      let first = true;
      ws.on('error', () => {});
      ws.on('message', (data) => {
        pve.frames.push(data);
        if (first && answer) ws.send(answer);
        first = false;
      });
    });
  });
  await new Promise((done) => server.listen(port, '127.0.0.1', done));
  pve.port = server.address().port;
  pve.url = `https://127.0.0.1:${pve.port}`;
  pve.close = () => new Promise((done) => { for (const s of pve.sockets) s.destroy(); server.close(done); });
  t.after(pve.close);
  return pve;
}

async function setup(t, { proxmox = {}, client, mayOpen = () => null, mayStay = () => true, ...options } = {}) {
  const web = await start(t);
  const cookie = await web.setup();
  const fake = await fakeProxmox(t, web.dir, proxmox);
  const { fingerprint } = await certificateOf(fake.url);
  const pve = makePve({ url: fake.url, token: TOKEN, fingerprint });
  t.after(() => pve.close());
  const lines = [];
  const used = client ? client(pve) : pve;
  const pve1 = { pve: () => used, mayOpen, mayStay };
  const consoles = attachConsole(web.app.server, { auth: web.auth, allowedHosts: ['console.lan'], log: (line) => lines.push(line), ...options, proxmox: (id) => (id === 'pve1' ? pve1 : null) });
  t.after(() => consoles.close());

  const host = web.base.slice('http://'.length);
  function open({ path = '/api/servers/pve1/apps/9901/console', headers = {}, ...rest } = {}) {
    const all = Object.entries({ origin: web.base, cookie, ...headers }).filter(([, value]) => value !== undefined);
    const ws = new WebSocket(`ws://${host}${path}`, { headers: Object.fromEntries(all), ...rest });
    const page = { ws, output: [], states: [], closed: null, status: null };
    ws.on('message', (data, binary) => (binary ? page.output.push(data) : page.states.push(JSON.parse(data))));
    ws.on('close', (code) => { page.closed = code; });
    ws.on('error', () => {});
    ws.on('unexpected-response', (req, res) => { page.status = res.statusCode; res.resume(); req.destroy(); });
    page.text = () => Buffer.concat(page.output).toString();
    t.after(() => ws.terminate());
    return page;
  }
  async function ready(options) {
    const page = open(options);
    await until(() => page.states[0], 'an answer for the page');
    assert.equal(page.states[0].state, 'ready', page.states[0].message);
    return page;
  }
  async function refused(options) {
    const page = open(options);
    await until(() => page.status || page.ws.readyState === WebSocket.OPEN, 'an answer');
    return page.status;
  }
  return { ...web, cookie, fake, pve, consoles, lines, open, ready, refused };
}

const quiet = (fake) => fake.requests.length === 0 && fake.received === 0;

test('needs an admin session and our origin', async (t) => {
  const c = await setup(t);
  assert.equal(await c.refused({ headers: { cookie: '' } }), 401);
  assert.equal(await c.refused({ headers: { origin: 'http://evil.example' } }), 403);
  assert.equal(await c.refused({ headers: { origin: 'null' } }), 403);
  assert.equal(await c.refused({ headers: { host: 'evil.example', origin: 'http://evil.example' } }), 421);
  assert.equal(await c.refused({ headers: { origin: undefined } }), 403, 'no Origin at all');
  assert.ok(quiet(c.fake));
  await c.ready();
  await c.ready({ headers: { host: 'console.lan', origin: 'http://console.lan' } });
});

test('a viewer is refused', async (t) => {
  const c = await setup(t);
  await c.auth.addUser({ name: 'guest', password: PASSWORD, role: 'viewer' });
  assert.equal(await c.refused({ headers: { cookie: await c.signIn('guest') } }), 403);
  assert.ok(quiet(c.fake));
});

test('any other upgrade gets a plain error', async (t) => {
  const c = await setup(t);
  for (const path of ['/', '/api/servers/pve1/apps/99/console', '/api/servers/pve1/apps/0990/console', '/api/servers/pve1/apps/9901/console/', '/api/servers/pve1/apps/9901/consoles', '/api/servers/pve1/apps/9901%2f/console', '/x/../api/servers/pve1/apps/9901/shell', '/api/servers/pve1/apps/1234567890/console']) {
    assert.equal(await c.refused({ path }), 404, path);
  }
  assert.ok(quiet(c.fake));
});

test('a session that cannot be read refuses instead of stopping the server', async (t) => {
  const c = await setup(t, { auth: { user() { throw new Error('disk full'); } } });
  assert.equal(await c.refused(), 500);
});

test('only what mayOpen allows, with its reason', async (t) => {
  const asked = [];
  const c = await setup(t, { mayOpen: async (vmid) => { asked.push(vmid); return vmid === 9901 ? null : 'This app is not listed.'; } });
  const page = c.open({ path: '/api/servers/pve1/apps/202/console' });
  await until(() => page.closed, 'the end');
  assert.deepEqual(page.states, [{ state: 'error', message: 'This app is not listed.' }]);
  assert.ok(quiet(c.fake));
  await c.ready();
  assert.deepEqual(asked, [202, 9901]);
});

test('without a server, or with too many consoles, it says so', async (t) => {
  const c = await setup(t, { limit: 1, client: (pve) => new Proxy({}, { get: (_, key) => pve[key] }), mayOpen: () => null });
  const first = await c.ready();
  const second = c.open();
  await until(() => second.closed, 'the end');
  assert.equal(second.states[0].state, 'error');
  assert.match(second.states[0].message, /too many/i);
  first.ws.close();
  await until(() => first.closed && c.fake.consoles[0].readyState === WebSocket.CLOSED, 'room for another');
  await c.ready();

  const none = await setup(t);
  const page = none.open({ path: '/api/servers/pve2/apps/9901/console' });
  await until(() => page.closed, 'the end');
  assert.equal(page.states[0].state, 'error');
});

test('input, output and resize as Proxmox expects them, byte by byte', async (t) => {
  const c = await setup(t, { every: { keepAlive: 40 } });
  const page = await c.ready();
  const { requests, frames, consoles } = c.fake;
  assert.deepEqual(requests.map((r) => r.method), ['POST', 'UPGRADE']);
  assert.equal(requests[0].url, '/api2/json/nodes/lab/lxc/9901/termproxy');
  const url = new URL(requests[1].url, c.fake.url);
  assert.equal(url.pathname, '/api2/json/nodes/localhost/lxc/9901/vncwebsocket');
  assert.deepEqual(Object.fromEntries(url.searchParams), { port: '5900', vncticket: TICKET });
  assert.equal(requests[1].headers.authorization, `PVEAPIToken=${TOKEN}`);
  assert.equal(requests[1].headers['sec-websocket-protocol'], 'binary');
  assert.equal(requests[1].headers['sec-websocket-extensions'], undefined, 'Proxmox knows no compression');
  assert.equal(frames[0].toString(), `oci-console@pve!console:${TICKET}\n`);

  const sent = () => frames.slice(1).filter((f) => f.toString() !== '2');
  const euro = Buffer.from('€');
  page.ws.send(Buffer.from('ñandú\r'));
  page.ws.send(euro.subarray(0, 1));
  page.ws.send(euro.subarray(1));
  page.ws.send(JSON.stringify({ resize: [120, 40] }));
  await until(() => sent().length === 4, 'four frames');
  assert.deepEqual(sent(), [
    Buffer.from('0:8:ñandú\r'),
    Buffer.concat([Buffer.from('0:1:'), euro.subarray(0, 1)]),
    Buffer.concat([Buffer.from('0:2:'), euro.subarray(1)]),
    Buffer.from('1:120:40:'),
  ]);

  consoles[0].send(euro.subarray(0, 2));
  consoles[0].send(Buffer.concat([euro.subarray(2), Buffer.from(' OK\r\n')]));
  await until(() => page.text() === '€ OK\r\n', 'the output');
  await until(() => frames.some((f) => f.toString() === '2'), 'a keep-alive');
});

test('the answer to the ticket may come in pieces or with output', async (t) => {
  const c = await setup(t, { proxmox: { answer: 'O' } });
  const page = c.open();
  await until(() => c.fake.frames.length, 'the ticket');
  c.fake.consoles[0].send('Khello');
  await until(() => page.text() === 'hello', 'the output');
  assert.equal(page.states[0].state, 'ready');
});

test('what the page sends before the console is ready is kept', async (t) => {
  const c = await setup(t, { proxmox: { answer: null } });
  const page = c.open();
  await until(() => c.fake.frames.length, 'the ticket');
  page.ws.send(JSON.stringify({ resize: [80, 24] }));
  page.ws.send(JSON.stringify({ resize: [100, 30] }));
  page.ws.send(Buffer.from('ls\r'));
  await sleep(30);
  assert.equal(c.fake.frames.length, 1, 'nothing before OK');
  c.fake.consoles[0].send('OK');
  await until(() => c.fake.frames.length === 3, 'both');
  assert.deepEqual(c.fake.frames.slice(1).map(String), ['1:100:30:', '0:3:ls\r']);
});

test('malformed messages are ignored and large ones close the console', async (t) => {
  const c = await setup(t);
  const page = await c.ready();
  for (const bad of ['', '{', 'null', '5', '[]', '{"resize":null}', '{"resize":[80]}', '{"resize":[80,24,1]}', '{"resize":[0,24]}', '{"resize":[80,1001]}', '{"resize":[80.5,24]}', '{"resize":["80",24]}', '{"resize":{"0":80,"1":24,"length":2}}']) page.ws.send(bad);
  page.ws.send(Buffer.alloc(0));
  page.ws.send(Buffer.alloc(64 * 1024, 97));
  await until(() => c.fake.frames.length > 1, 'the good one');
  assert.equal(c.fake.frames.length, 2);
  assert.equal(c.fake.frames[1].length, 64 * 1024 + '0:65536:'.length);
  page.ws.send(Buffer.alloc(64 * 1024 + 1));
  await until(() => page.closed, 'the end');
  assert.equal(page.closed, 1009);
  await until(() => c.fake.consoles[0].readyState === WebSocket.CLOSED, 'the Proxmox side to close');
});

test('the ticket and the token never reach the browser or the log', async (t) => {
  const said = t.mock.method(console, 'error', () => {});
  const c = await setup(t);
  const page = await c.ready();
  c.fake.consoles[0].send('welcome');
  await until(() => page.output.length, 'output');
  page.ws.close();
  await until(() => c.lines.length === 2, 'the log');

  const bad = [
    { answer: 'authentication failed' },
    { upgrade: (s) => s.end(`HTTP/1.1 403 ${TICKET}\r\nContent-Length: 0\r\n\r\n`) },
    { upgrade: (s) => s.destroy() },
  ];
  const seen = [page.states, c.lines];
  for (const proxmox of bad) {
    const d = await setup(t, { proxmox });
    const p = d.open();
    await until(() => p.closed, 'the end');
    assert.deepEqual(p.states.map((s) => s.state), ['error']);
    seen.push(p.states, d.lines, p.text());
  }
  const failing = await setup(t, { client: (pve) => ({ ...pve, termproxy: async () => { throw new Error(`no: ${TICKET} ${TOKEN}`); } }) });
  const p = failing.open();
  await until(() => p.closed, 'the end');
  seen.push(p.states, failing.lines, said.mock.calls.map((call) => call.arguments.map(String)));
  assert.doesNotMatch(JSON.stringify(seen), /secret/);
});

test('one line when it opens and one when it closes', async (t) => {
  const c = await setup(t);
  const page = await c.ready();
  page.ws.send(Buffer.from('private words'));
  await until(() => c.fake.frames.length === 2, 'input');
  page.ws.close();
  await until(() => c.lines.length === 2, 'both lines');
  assert.deepEqual(c.lines.map((l) => [l.console, l.user, l.vmid]), [['open', 'admin', 9901], ['close', 'admin', 9901]]);
  assert.equal(typeof c.lines[1].seconds, 'number');
  assert.doesNotMatch(JSON.stringify(c.lines), /private/);
});

test('a changed certificate receives neither token nor ticket', async (t) => {
  // The ticket is already here when the certificate changes: only the WebSocket is left to protect.
  const c = await setup(t, { client: (pve) => ({ ...pve, termproxy: async () => ({ user: 'u@pve', ticket: TICKET, port: 5900 }) }) });
  await c.fake.close();
  const other = await fakeProxmox(t, c.dir, { name: 'b', port: c.fake.port });
  let connected = 0;
  other.sockets.add = function add(s) { connected += 1; return Set.prototype.add.call(this, s); };
  const page = c.open();
  await until(() => page.closed, 'the end');
  assert.equal(page.states[0].state, 'error');
  assert.match(page.states[0].message, /different certificate/);
  await sleep(30);
  assert.equal(connected, 1, 'it did reach the other server');
  assert.ok(quiet(other), 'and told it nothing');
  assert.equal(other.sockets.size, 0);
});

test('closing the page closes the Proxmox side', async (t) => {
  const c = await setup(t);
  for (const leave of ['close', 'terminate']) {
    const page = await c.ready();
    page.ws[leave]();
    await until(() => c.fake.consoles.at(-1).readyState === WebSocket.CLOSED, `Proxmox closed after ${leave}`);
  }
});

test('closing the Proxmox side closes the page', async (t) => {
  const c = await setup(t);
  for (const leave of ['close', 'terminate']) {
    const page = await c.ready();
    c.fake.consoles.at(-1).send('last words');
    if (leave === 'terminate') await until(() => page.output.length, 'the output');
    c.fake.consoles.at(-1)[leave]();
    await until(() => page.closed, `the page closed after ${leave}`);
    assert.equal(page.text(), 'last words');
    assert.equal(page.states.at(-1).state, 'closed');
  }
});

// Proxmox's termproxy often misses that the shell ended and keeps the connection open: what dtach says is all there is.
test('the shell ending closes the console, even when Proxmox keeps it open', async (t) => {
  const c = await setup(t);
  const bye = '\x1b[999H\r\n[EOF - dtach terminating]\r\n';
  for (const pieces of [[`exit\r\n${bye}\x1b[?25h`], ['exit\r\n\x1b[999H\r\n[EOF - dt', 'ach terminating]\r\n']]) {
    const page = await c.ready();
    for (const piece of pieces) {
      c.fake.consoles.at(-1).send(piece);
      await until(() => page.text().endsWith(piece), 'the output');
    }
    await until(() => page.closed, 'the end');
    assert.deepEqual(page.states.at(-1), { state: 'closed', message: 'The console ended.' });
    await until(() => c.fake.consoles.at(-1).readyState === WebSocket.CLOSED, 'the Proxmox side to close');
  }
});

test('the same words from a program do not close the console', async (t) => {
  const c = await setup(t);
  const page = await c.ready();
  c.fake.consoles[0].send('$ cat notes\r\n[EOF - dtach terminating]\r\n');
  c.fake.consoles[0].send('$ ');
  await until(() => page.text().endsWith('$ '), 'the output');
  await sleep(30);
  assert.equal(page.closed, null);
});

test('leaving while connecting leaves nothing open', async (t) => {
  let release;
  const gate = () => new Promise((done) => { release = done; });
  const left = async (c, page) => {
    page.ws.terminate();
    await sleep(30);
    release?.();
    await sleep(50);
    assert.equal(c.fake.consoles.length, 0);
    assert.deepEqual(c.lines.map((l) => l.console), []);
  };

  const asking = await setup(t, { mayOpen: async () => { await gate(); return null; } });
  let page = asking.open();
  await until(() => release, 'mayOpen');
  await left(asking, page);
  assert.ok(quiet(asking.fake), 'mayOpen: Proxmox was never asked');

  release = null;
  const ticket = await setup(t, { proxmox: { termproxy: gate } });
  page = ticket.open();
  await until(() => release, 'termproxy');
  await left(ticket, page);
  assert.deepEqual(ticket.fake.requests.map((r) => r.method), ['POST'], 'termproxy: no console after it');

  release = null;
  let held;
  const shaking = await setup(t, { proxmox: { upgrade: (s) => { held = s; s.on('error', () => {}); s.resume(); } } });
  page = shaking.open();
  await until(() => held, 'the handshake');
  await left(shaking, page);
  await until(() => held.destroyed, 'the handshake to be dropped');
});

test('a Proxmox that never answers is given up', async (t) => {
  const c = await setup(t, { proxmox: { answer: null }, every: { connect: 100 } });
  const page = c.open();
  await until(() => page.closed, 'the end');
  assert.equal(page.states[0].state, 'error');
  await until(() => c.fake.consoles[0].readyState === WebSocket.CLOSED, 'the Proxmox side to close');
});

test('signing out ends the console', async (t) => {
  const c = await setup(t, { every: { session: 30 } });
  const page = await c.ready();
  await sleep(80);
  assert.equal(page.closed, null, 'a good session goes on');
  await c.call('POST', '/api/logout', { cookie: c.cookie });
  await until(() => page.closed, 'the end');
  assert.equal(page.states.at(-1).state, 'closed');
  assert.match(page.states.at(-1).message, /sign in/i);
  await until(() => c.fake.consoles[0].readyState === WebSocket.CLOSED, 'the Proxmox side to close');
});

test('an expired session or a lost role ends the console', async (t) => {
  const c = await setup(t, { every: { session: 30 } });
  await c.auth.addUser({ name: 'second', password: PASSWORD, role: 'admin' });
  const second = await c.ready({ headers: { cookie: await c.signIn('second') } });
  const first = await c.ready();
  await c.auth.changeUser('second', { role: 'viewer' });
  await until(() => second.closed, 'the end of the lost role');
  assert.equal(first.closed, null);
  c.clock.now += 31 * 24 * 3600 * 1000;
  await until(() => first.closed, 'the end of the expired one');
});

test('a browser that does not answer is dropped', async (t) => {
  const c = await setup(t, { every: { ping: 40 } });
  const good = await c.ready();
  const gone = await c.ready({ autoPong: false });
  await until(() => gone.closed, 'the end');
  await until(() => c.fake.consoles[1].readyState === WebSocket.CLOSED, 'the Proxmox side to close');
  assert.equal(good.closed, null);
});

test('a browser that stops reading stops Proxmox, and loses nothing', async (t) => {
  const c = await setup(t);
  const page = await c.ready();
  const from = c.fake.consoles[0];
  const size = 64 << 20;
  page.ws.pause();
  for (let sent = 0; sent < size; sent += 1 << 16) from.send(Buffer.alloc(1 << 16, 120));
  let last = -1;
  await until(() => {
    const still = from.bufferedAmount === last;
    last = from.bufferedAmount;
    return still && last < size;
  }, 'a standstill');
  await sleep(200);
  assert.ok(from.bufferedAmount > size / 2, `most of it waits in Proxmox: ${from.bufferedAmount}`);
  page.ws.resume();
  const got = () => page.output.reduce((sum, d) => sum + d.length, 0);
  await until(() => got() === size, 'all of it');
});

test('close ends every console and answers no more upgrades', async (t) => {
  const c = await setup(t);
  const pages = [await c.ready(), await c.ready()];
  c.consoles.close();
  await until(() => pages.every((p) => p.closed), 'the end');
  await until(() => c.fake.consoles.every((ws) => ws.readyState === WebSocket.CLOSED), 'the Proxmox side to close');
  assert.equal(c.app.server.listenerCount('upgrade'), 0);
});

test('a client that resets the connection while refused harms nothing', async (t) => {
  const c = await setup(t);
  const socket = net.connect(c.app.server.address().port, '127.0.0.1');
  socket.on('error', () => {});
  socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n', () => socket.resetAndDestroy());
  await sleep(30);
  await c.ready();
});
