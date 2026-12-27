import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { totp } from '../auth.js';
import { start, PASSWORD } from './helper.js';

const MINUTE = 60000;
const OPEN = ['GET /api/state', 'POST /api/setup', 'POST /api/login', 'GET /api/health'];
const sample = (r) => r.path.replace(/:\w+/g, '9901');

test('every route except state, setup, login and health needs a session', async (t) => {
  const c = await start(t);
  await c.setup();
  assert.ok(c.app.routes.length > OPEN.length);
  for (const r of c.app.routes) {
    if (OPEN.includes(`${r.method} ${r.path}`)) continue;
    assert.equal((await c.call(r.method, sample(r))).status, 401, `${r.method} ${r.path}`);
  }
  assert.deepEqual(c.app.routes.filter((r) => r.role === null).map((r) => `${r.method} ${r.path}`).sort(), [...OPEN].sort());
});

test('a viewer cannot call any admin route', async (t) => {
  const c = await start(t);
  const admin = await c.setup();
  await c.call('POST', '/api/users', { cookie: admin, body: { name: 'ana', password: PASSWORD, role: 'viewer' } });
  const viewer = await c.signIn('ana');
  assert.equal((await c.call('GET', '/api/state', { cookie: viewer })).body.user.role, 'viewer');
  const closed = c.app.routes.filter((r) => r.role === 'admin');
  assert.ok(closed.length);
  for (const r of closed) assert.equal((await c.call(r.method, sample(r), { cookie: viewer })).status, 403, `${r.method} ${r.path}`);
});

test('five wrong passwords lock the account for 15 minutes', async (t) => {
  const c = await start(t);
  await c.setup();
  for (let i = 0; i < 5; i++) assert.equal((await c.call('POST', '/api/login', { body: { name: 'admin', password: 'wrong' } })).status, 401);
  assert.equal((await c.call('POST', '/api/login', { body: { name: 'admin', password: PASSWORD } })).status, 429);
  c.clock.now += 15 * MINUTE + 1;
  assert.equal((await c.call('POST', '/api/login', { body: { name: 'admin', password: PASSWORD } })).status, 200);
});

test('a two-factor code works once', async (t) => {
  const c = await start(t);
  const cookie = await c.setup();
  const { secret } = (await c.call('POST', '/api/account/totp', { cookie })).body;
  const code = () => totp(secret, Math.floor(c.clock.now / 30000));
  assert.equal((await c.call('POST', '/api/account/totp/confirm', { cookie, body: { code: code() } })).status, 200);
  c.clock.now += MINUTE;
  const first = await c.call('POST', '/api/login', { body: { name: 'admin', password: PASSWORD } });
  assert.deepEqual([first.body.needCode, first.cookie], [true, null]);
  const used = code();
  assert.ok((await c.call('POST', '/api/login', { body: { token: first.body.token, code: used } })).cookie);
  const second = await c.call('POST', '/api/login', { body: { name: 'admin', password: PASSWORD } });
  assert.equal((await c.call('POST', '/api/login', { body: { token: second.body.token, code: used } })).status, 401);
});

test('the first admin can be created only once and only in the first 15 minutes', async (t) => {
  const late = await start(t);
  late.clock.now += 15 * MINUTE + 1;
  assert.equal((await late.call('POST', '/api/setup', { body: { name: 'admin', password: PASSWORD } })).status, 403);
  const c = await start(t);
  assert.ok(await c.setup());
  assert.equal((await c.call('POST', '/api/setup', { body: { name: 'other', password: PASSWORD } })).status, 403);
});

test('sessions last 30 days, survive a restart and end on sign-out or password change', async (t) => {
  const c = await start(t);
  const cookie = await c.setup();
  const again = await start(t, { dir: c.dir });
  assert.equal((await again.call('GET', '/api/state', { cookie })).body.user.name, 'admin');
  again.clock.now += 31 * 24 * 60 * MINUTE;
  assert.equal((await again.call('GET', '/api/state', { cookie })).body.user, null);
  const other = await c.signIn();
  await c.call('POST', '/api/logout', { cookie: other });
  assert.equal((await c.call('GET', '/api/state', { cookie: other })).body.user, null);
  await c.call('POST', '/api/account/password', { cookie, body: { current: PASSWORD, password: 'another long one' } });
  assert.equal((await c.call('GET', '/api/state', { cookie })).body.user, null);
  assert.ok(await c.signIn('admin', 'another long one'));
});

test('the last admin cannot be removed or demoted', async (t) => {
  const c = await start(t);
  const cookie = await c.setup();
  assert.equal((await c.call('PUT', '/api/users/admin', { cookie, body: { role: 'viewer' } })).status, 400);
  assert.equal((await c.call('DELETE', '/api/users/admin', { cookie })).status, 400);
});

test('users.json is written with mode 600 and holds no password or session', async (t) => {
  const c = await start(t);
  const cookie = await c.setup();
  const file = path.join(c.dir, 'users.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(!text.includes(PASSWORD) && !text.includes(cookie.split('=')[1]));
});

test('a damaged users file stops the console instead of opening a new setup', async (t) => {
  const c = await start(t);
  await c.setup();
  fs.writeFileSync(path.join(c.dir, 'users.json'), '{');
  await assert.rejects(start(t, { dir: c.dir }), /users\.json/);
});
