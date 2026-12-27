// The web server: routes, roles and static files.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeAuth } from './auth.js';
import { makeConsole } from './console.js';
import { Problem } from './errors.js';
import { HEADERS, checkWrite, hostAllowed, readJson } from './guard.js';
import { makeStore } from './store.js';
import { attachConsole } from './term.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
const RANK = { viewer: 1, admin: 2 };

export function makeApp({ store, auth, allowedHosts = [], web = path.join(HERE, '../web/dist'), server: connected = () => null, docker = () => 0, extend = () => {}, log = (line) => console.log(JSON.stringify(line)) }) {
  const routes = [];
  // role: null = anyone, 'viewer' = anyone signed in, 'admin'
  function route(method, pattern, role, handler) {
    if (role !== null && !RANK[role]) throw new Error(`Bad role for ${pattern}`);
    const match = new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`);
    routes.push({ method, path: pattern, role, match, handler });
  }

  route('GET', '/api/health', null, () => ({ ok: true }));
  route('GET', '/api/state', null, ({ req }) => {
    const user = auth.user(req);
    const secure = req.socket.encrypted === true || req.headers['x-forwarded-proto'] === 'https';
    return { ...auth.state(), user, server: user ? connected() : null, docker: user ? docker() : 0, secure };
  });
  route('POST', '/api/setup', null, ({ req, res, body }) => auth.setup(req, res, body));
  route('POST', '/api/login', null, ({ req, res, body }) => auth.login(req, res, body));
  route('POST', '/api/logout', 'viewer', ({ req, res }) => auth.logout(req, res));
  route('POST', '/api/account/password', 'viewer', ({ user, body }) => auth.changePassword(user, body));
  route('POST', '/api/account/totp', 'viewer', ({ user }) => auth.startTwoFactor(user));
  route('POST', '/api/account/totp/confirm', 'viewer', ({ user, body }) => auth.confirmTwoFactor(user, body));
  route('DELETE', '/api/account/totp', 'viewer', ({ user, body }) => auth.stopTwoFactor(user, body));
  route('GET', '/api/users', 'admin', () => auth.users());
  route('POST', '/api/users', 'admin', ({ body }) => auth.addUser(body));
  route('PUT', '/api/users/:name', 'admin', ({ params, body }) => auth.changeUser(params.name, body));
  route('DELETE', '/api/users/:name', 'admin', ({ user, params }) => auth.removeUser(user, params.name));

  extend({ route }, { store, auth });

  function send(res, status, value, headers = {}) {
    if (res.headersSent) return;
    res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(value));
  }

  async function api(req, res, url) {
    const from = req.socket.remoteAddress;
    const reading = req.method === 'GET';
    const here = routes.map((r) => ({ ...r, found: r.match.exec(url.pathname) })).filter((r) => r.found);
    const hit = here.find((r) => r.method === req.method);
    if (!hit) throw new Problem(here.length ? 405 : 404, 'There is nothing here.');
    if (!reading) checkWrite(req);
    const user = auth.user(req);
    if (hit.role && !user) throw new Problem(401, 'Sign in first.');
    if (hit.role && RANK[user.role] < RANK[hit.role]) throw new Problem(403, 'Your account can only look.');
    let params;
    try {
      params = Object.fromEntries(Object.entries(hit.found.groups || {}).map(([k, v]) => [k, decodeURIComponent(v)]));
    } catch {
      throw new Problem(400, 'The address is not valid.');
    }
    const audit = (outcome) => {
      if (!reading) log({ t: new Date().toISOString(), change: `${req.method} ${hit.path}`, ...params, user: user?.name, from, outcome });
    };
    try {
      const value = await hit.handler({ req, res, url, params, user, body: reading ? {} : await readJson(req) });
      audit('ok');
      if (value !== undefined) send(res, 200, value); // undefined: the handler answers by itself
    } catch (e) {
      audit(e.status ? `refused (${e.status})` : 'failed');
      throw e;
    }
  }

  function page(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new Problem(405, 'There is nothing here.');
    let file = path.join(web, path.normalize(decodeURIComponent(url.pathname)));
    if (!file.startsWith(web + path.sep) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) file = path.join(web, 'index.html');
    if (!fs.existsSync(file)) throw new Problem(404, 'The pages are not built.');
    const lasting = file.startsWith(path.join(web, 'assets'));
    res.writeHead(200, { ...HEADERS, 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': lasting ? 'max-age=31536000, immutable' : 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!hostAllowed(req, allowedHosts)) throw new Problem(421, 'This name is not allowed. Add it to ALLOWED_HOSTS.');
      const url = new URL(req.url, 'http://console');
      if (url.pathname.startsWith('/api/')) await api(req, res, url);
      else page(req, res, url);
    } catch (e) {
      if (!e.status) console.error(e);
      send(res, e.status || 500, { error: e.status ? e.message : 'Something went wrong. The details are in the console\'s log.' }, e.status === 413 ? { Connection: 'close' } : {});
    }
  });

  return {
    server,
    routes,
    route,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const store = makeStore(process.env.DATA_DIR || '/data');
  const auth = makeAuth({ store });
  const allowedHosts = (process.env.ALLOWED_HOSTS || '').split(',').map((h) => h.trim()).filter(Boolean);
  let parts;
  const app = makeApp({ store, auth, allowedHosts, server: () => parts.server(), docker: () => parts.docker(), extend: (web, given) => { parts = makeConsole(web, { ...given, release: { enabled: process.env.UPDATE_CHECK !== 'false' } }); } });
  const consoles = attachConsole(app.server, { auth, allowedHosts, pve: parts.connection.pve, mayOpen: parts.mayOpen, mayStay: parts.mayStay, log: (line) => console.log(JSON.stringify(line)) });
  app.server.listen(Number(process.env.PORT) || 8090, () => console.log(`Nucleus listens on port ${app.server.address().port}`));
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { consoles.close(); parts.close(); app.close(); process.exit(0); });
}
