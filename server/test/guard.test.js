import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { start, PASSWORD } from './helper.js';

const ask = (c, headers, method = 'GET', path = '/api/state') => new Promise((done, fail) => {
  const req = http.request(c.base + path, { method, headers }, (res) => { res.resume(); done(res); });
  req.on('error', fail);
  req.end(method === 'GET' ? undefined : '{}');
});

test('an unknown host name is refused, an address or a listed name is not', async (t) => {
  const c = await start(t, { allowedHosts: ['edge.example.ts.net'] });
  assert.equal((await ask(c, { host: 'evil.example' })).statusCode, 421);
  for (const host of ['192.0.2.6:8090', 'localhost', '[::1]:80', 'EDGE.example.ts.net']) assert.equal((await ask(c, { host })).statusCode, 200, host);
});

test('another site cannot make changes', async (t) => {
  const c = await start(t);
  const good = { 'content-type': 'application/json', 'x-oci-console': '1' };
  const login = (headers) => ask(c, headers, 'POST', '/api/logout');
  assert.equal((await login({ ...good, origin: 'http://evil.example' })).statusCode, 403);
  assert.equal((await login({ ...good, origin: 'null' })).statusCode, 403);
  assert.equal((await login({ 'content-type': 'application/json' })).statusCode, 403);
  assert.equal((await login({ ...good, 'content-type': 'text/plain' })).statusCode, 403);
  assert.equal((await login({ ...good, origin: c.base })).statusCode, 401);
});

test('answers carry the browser protections and the cookie is strict', async (t) => {
  const c = await start(t);
  const res = await ask(c, {});
  assert.equal(res.headers['x-frame-options'], 'DENY');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.match(res.headers['content-security-policy'], /default-src 'self'/);
  assert.equal(res.headers['cache-control'], 'no-store');
  const made = await c.call('POST', '/api/setup', { body: { name: 'admin', password: PASSWORD } });
  for (const part of ['HttpOnly', 'SameSite=Strict', 'Path=/']) assert.ok(made.setCookie.includes(part));
  assert.ok(!made.setCookie.includes('Secure'));
});

test('a large or broken body is refused and an unknown route is 404', async (t) => {
  const c = await start(t);
  assert.equal((await c.call('POST', '/api/login', { body: { name: 'x'.repeat(2 << 20) } }).catch(() => ({ status: 413 }))).status, 413);
  assert.equal((await fetch(`${c.base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-oci-console': '1' }, body: '{' })).status, 400);
  assert.equal((await c.call('GET', '/api/nothing')).status, 404);
});
