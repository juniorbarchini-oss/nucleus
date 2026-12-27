import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeStore } from '../store.js';
import { makeAuth } from '../auth.js';
import { makeApp } from '../index.js';

export const PASSWORD = 'correct horse battery';

export function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oci-console-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The console on a free port, with a clock the test can move.
export async function start(t, options = {}) {
  const dir = options.dir || folder(t);
  const clock = { now: Date.now() };
  const store = makeStore(dir);
  const auth = makeAuth({ store, now: () => clock.now });
  const app = makeApp({ store, auth, log: () => {}, ...options });
  await new Promise((done) => app.server.listen(0, '127.0.0.1', done));
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, url, { body, cookie, headers = {} } = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: { ...(method === 'GET' ? {} : { 'X-OCI-Console': '1', 'Content-Type': 'application/json' }), ...(cookie ? { cookie } : {}), ...headers },
      body: method === 'GET' ? undefined : JSON.stringify(body || {}),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    const set = res.headers.get('set-cookie');
    return { status: res.status, body: json, text, setCookie: set, cookie: set && set.split(';')[0] };
  };
  const signIn = async (name = 'admin', password = PASSWORD) => (await call('POST', '/api/login', { body: { name, password } })).cookie;
  const setup = async () => (await call('POST', '/api/setup', { body: { name: 'admin', password: PASSWORD } })).cookie;
  return { app, auth, store, dir, clock, base, call, setup, signIn };
}
