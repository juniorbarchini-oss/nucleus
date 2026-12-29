// The Proxmox VE API through a token that can look, switch the listed apps and open their console.
import https from 'node:https';
import tls from 'node:tls';
import { Problem } from './errors.js';

const TIMEOUT = 15000;
const LOOK = ['VM.Audit', 'Datastore.Audit', 'Sys.Audit', 'SDN.Audit'];
const ACT = ['VM.PowerMgmt', 'VM.Console'];
const ACTIONS = ['start', 'shutdown', 'stop', 'reboot'];

export function parseUrl(text, port = 8006) {
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new Problem(400, `That address is not valid. It should look like https://192.168.1.10:${port}.`);
  }
  if (url.protocol !== 'https:' || url.username) throw new Problem(400, 'The address must start with https://.');
  return `https://${url.hostname}:${url.port || port}`;
}

const target = (url) => {
  const u = new URL(url);
  return { host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port) || 443, rejectUnauthorized: false };
};
const unreachable = (e) => new Problem(503, `Proxmox does not answer (${e.code || e.message}).`);

function connect(url, extra = {}) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ ...target(url), ...extra }, () => { socket.setTimeout(0); resolve(socket); });
    socket.setTimeout(6000, () => socket.destroy(Object.assign(new Error('no answer'), { code: 'ETIMEDOUT' })));
    socket.on('error', (e) => reject(unreachable(e)));
  });
}

// The certificate, without sending anything. A person confirms it once.
export async function certificateOf(url) {
  const socket = await connect(url);
  const found = socket.getPeerCertificate();
  socket.destroy();
  return { fingerprint: found.fingerprint256, name: found.subject?.CN || '', until: found.valid_to };
}

// A connection that is only handed over when the certificate is the confirmed one.
export async function trusted(url, fingerprint, extra) {
  const socket = await connect(url, extra);
  if (!fingerprint || socket.getPeerCertificate().fingerprint256 !== fingerprint) {
    socket.destroy();
    throw new Problem(503, 'Proxmox shows a different certificate than the one you confirmed. If you renewed it, confirm the new one in Settings.');
  }
  return socket;
}

export function makePve({ url, token, fingerprint, idle = 3000 }) {
  // Proxmox closes a connection after 5 s without use, so it is left before that.
  const agent = new https.Agent({ keepAlive: true, maxSockets: 6, timeout: idle });
  agent.createConnection = (_options, done) => {
    trusted(url, fingerprint).then((socket) => done(null, socket), done);
  };

  function request(method, path, query, again = method === 'GET') {
    const search = query ? `?${new URLSearchParams(query)}` : '';
    return new Promise((resolve, reject) => {
      const req = https.request({ ...target(url), agent, method, path: `/api2/json${path}${search}`, timeout: TIMEOUT, headers: { Authorization: `PVEAPIToken=${token}`, ...(method === 'GET' ? {} : { 'Content-Length': 0 }) } }, async (res) => {
        try {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          if (res.statusCode === 401) throw new Problem(502, 'Proxmox no longer accepts the console\'s token.');
          if (res.statusCode !== 200) throw new Problem(502, `Proxmox answered: ${res.statusMessage || res.statusCode}`);
          resolve(JSON.parse(Buffer.concat(chunks)).data);
        } catch (e) {
          reject(e.status ? e : unreachable(e));
        }
      });
      req.on('timeout', () => req.destroy(new Error('it took too long')));
      req.on('error', (e) => {
        // The server hung up just as this was being sent. Reading again is safe; an order is never repeated.
        if (again && req.reusedSocket && ['ECONNRESET', 'EPIPE'].includes(e.code)) return resolve(request(method, path, query, false));
        reject(e.status ? e : unreachable(e));
      });
      req.end();
    });
  }
  const container = (vmid) => {
    if (!/^[1-9]\d{2,8}$/.test(String(vmid))) throw new Problem(400, 'That is not a container number.');
    return `/nodes/localhost/lxc/${vmid}`;
  };

  return {
    url,
    fingerprint,
    token,
    get: (path, query) => request('GET', path, query),
    power(vmid, action) {
      if (!ACTIONS.includes(action)) throw new Problem(400, 'That action does not exist.');
      return request('POST', `${container(vmid)}/status/${action}`);
    },
    // Unlike the rest of the API, termproxy does not take "localhost": it looks for the container's file under that name.
    async termproxy(vmid) {
      const path = container(vmid);
      const node = (await request('GET', '/cluster/status')).find((n) => n.type === 'node' && n.local)?.name;
      if (!/^[a-z0-9][a-z0-9-]*$/i.test(node ?? '')) throw new Problem(502, 'Proxmox did not say the name of its node.');
      return request('POST', `${path.replace('localhost', node)}/termproxy`);
    },
    close: () => agent.destroy(),
  };
}

// What a token can do beyond what the console needs.
export function extraPermissions(permissions) {
  return Object.entries(permissions).flatMap(([path, given]) => {
    const needed = /^\/vms\/\d+$/.test(path) ? [...LOOK, ...ACT] : LOOK;
    return Object.keys(given).filter((p) => given[p] && !needed.includes(p)).map((p) => `${p} on ${path}`);
  });
}
