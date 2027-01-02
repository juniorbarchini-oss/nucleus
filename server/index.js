// The web server: routes, roles and static files.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeAgents } from './agents.js';
import { makeAuth } from './auth.js';
import { makeConsole } from './console.js';
import { Problem } from './errors.js';
import { HEADERS, checkWrite, hostAllowed, readJson, sameOrigin } from './guard.js';
import { makeMcp } from './mcp.js';
import { makeStore } from './store.js';
import { attachConsole } from './term.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
const RANK = { viewer: 1, admin: 2 };

export function makeApp({ store, auth, allowedHosts = [], web = path.join(HERE, '../web/dist'), servers = () => [], docker = () => 0, extend = () => {}, log = (line) => console.log(JSON.stringify(line)) }) {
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
    return { ...auth.state(), user, servers: user ? servers() : [], docker: user ? docker() : 0, secure };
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

  const agents = makeAgents({ store });
  route('GET', '/api/agents', 'admin', () => agents.list());
  route('POST', '/api/agents', 'admin', ({ body }) => agents.create(body));
  route('DELETE', '/api/agents/:id', 'admin', ({ params }) => agents.remove(params.id));

  extend({ route }, { store, auth });

  function send(res, status, value, headers = {}) {
    if (res.headersSent) return;
    res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(value));
  }

  async function api(req, res, url) {
    const reading = req.method === 'GET';
    const hit = find(req.method, url);
    if (!reading) checkWrite(req);
    const value = await perform(hit, { req, res, url, user: auth.user(req), from: req.socket.remoteAddress, read: () => (reading ? {} : readJson(req)) });
    if (value !== undefined) send(res, 200, value); // undefined: the handler answers by itself
  }

  function find(method, url) {
    const here = routes.map((r) => ({ ...r, found: r.match.exec(url.pathname) })).filter((r) => r.found);
    const hit = here.find((r) => r.method === method);
    if (!hit) throw new Problem(here.length ? 405 : 404, 'There is nothing here.');
    return hit;
  }

  // The same for a page and for an agent: the role, the work, and the line in the log.
  async function perform(hit, { req, res, url, user, from, read }) {
    if (hit.role && !user) throw new Problem(401, 'Sign in first.');
    if (hit.role && RANK[user.role] < RANK[hit.role]) throw new Problem(403, 'Your account can only look.');
    let params;
    try {
      params = Object.fromEntries(Object.entries(hit.found.groups || {}).map(([k, v]) => [k, decodeURIComponent(v)]));
    } catch {
      throw new Problem(400, 'The address is not valid.');
    }
    const audit = (outcome) => {
      if (hit.method !== 'GET') log({ t: new Date().toISOString(), change: `${hit.method} ${hit.path}`, ...params, user: user?.name, from, outcome });
    };
    try {
      const value = await hit.handler({ req, res, url, params, user, body: await read() });
      audit('ok');
      return value;
    } catch (e) {
      audit(e.status ? `refused (${e.status})` : 'failed');
      throw e;
    }
  }

  const mcp = makeMcp({
    agents,
    perform({ method, path: where, body = {}, user, from }) {
      const url = new URL(where, 'http://console');
      // Nothing in a name can lead somewhere else, and these are never for an agent.
      if (url.pathname !== where.split('?')[0] || /^\/api\/(users|agents|account|login|logout|setup|state|live|notifications)\b/.test(url.pathname)) throw new Problem(400, 'A value of the request is not valid.');
      return perform(find(method, url), { url, user, from, read: () => body });
    },
  });
  async function agent(req, res) {
    if (!sameOrigin(req)) throw new Problem(403, 'Request blocked: it did not come from this console.'); // agents send no Origin
    if (req.method !== 'POST') throw new Problem(405, 'Agents talk to this address with POST.');
    const [status, body] = await mcp.handle(req, () => readJson(req, { list: true }));
    if (body) return send(res, status, body, status === 401 ? { 'WWW-Authenticate': 'Bearer realm="nucleus"' } : {});
    res.writeHead(status, HEADERS);
    return res.end();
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
      else if (url.pathname === '/mcp') await agent(req, res);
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
  const app = makeApp({ store, auth, allowedHosts, servers: () => parts.servers(), docker: () => parts.docker(), extend: (web, given) => { parts = makeConsole(web, { ...given, release: { enabled: process.env.UPDATE_CHECK !== 'false' } }); } });
  const consoles = attachConsole(app.server, { auth, allowedHosts, proxmox: parts.proxmox, log: (line) => console.log(JSON.stringify(line)) });
  app.server.listen(Number(process.env.PORT) || 8090, () => console.log(`Nucleus listens on port ${app.server.address().port}`));
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { consoles.close(); parts.close(); app.close(); process.exit(0); });
}
