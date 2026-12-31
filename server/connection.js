// The Proxmox servers: their settings, and the open links to each one.
import { Problem } from './errors.js';
import { hostKeyOf, install, invite, makeHostLink, newKey } from './hostlink.js';
import { certificateOf, extraPermissions, makePve, parseUrl } from './pve.js';

const text = (value, name) => {
  if (typeof value !== 'string' || !value || value.length > 500) throw new Problem(400, `The ${name} is missing.`);
  return value;
};

function place({ url, host, port = 22 }) {
  const good = parseUrl(text(url, 'address'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Problem(400, 'The SSH port is not valid.');
  return { url: good, host: host ? text(host, 'SSH address') : new URL(good).hostname, port };
}

const ID = /^[a-z][a-z0-9-]{0,31}$/;
const PENDING = 15 * 60000; // how long a key that was offered can be used here
const LASTS = 20 * 60000; // and on the server
const TAKEN = ['storage', 'apps', 'activity', 'probe']; // words of the addresses

// The ID is made once, from the first name, and stays when the name changes.
export function newId(name, used) {
  const plain = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const base = (/^[a-z]/.test(plain) ? plain : `pve-${plain}`).slice(0, 24).replace(/-+$/, '');
  for (let n = 1; ; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    if (!used.includes(id) && !TAKEN.includes(id)) return id;
  }
}

function distinct(plain, host, used) {
  for (let n = 0; ; n++) {
    const name = [plain, `${plain} (${host})`][n] ?? `${plain} (${host}, ${n})`;
    if (!used.includes(name)) return name;
  }
}

// Versions before 1.1 knew a single server. What was kept about it goes to its ID. The list is
// written last, so a cut halfway only means doing it again.
function convert(store) {
  const old = store.read('server', null);
  if (old && !store.read('servers', null)) {
    const id = newId(old.name ?? old.host, []);
    store.write(`versions-${id}`, store.read('versions', {}));
    store.write('queue', store.read('queue', []).map((item) => ({ server: id, ...item })));
    const { proxmox, ...others } = store.read('storage', {});
    store.write('storage', { ...(proxmox && { [`proxmox/${id}`]: proxmox }), ...others });
    store.write('servers', [{ id, ...old }]);
  }
  if (old) store.write('server', null); // its key is in the list now
}

function makeConnection(settings) {
  let pve = null;
  let link = null;
  const close = () => { pve?.close(); link?.close(); };
  function open(next) {
    close();
    settings = next;
    pve = makePve({ url: settings.url, token: settings.token, fingerprint: settings.certificate });
    link = makeHostLink({ host: settings.host, port: settings.port, key: settings.key, fingerprint: settings.hostKey });
  }
  open(settings);
  return {
    id: settings.id,
    pve: () => pve,
    link: () => link,
    name: () => settings.name,
    server: () => ({ id: settings.id, name: settings.name, url: settings.url, host: settings.host, port: settings.port, certificate: settings.certificate, hostKey: settings.hostKey }),
    settings: () => settings,
    open,
    close,
  };
}

export function makeConnections({ store, now = Date.now }) {
  convert(store);
  // Versions before 1.0.5 could also read Portainer: its key is not kept.
  if (store.read('portainer', null)) store.write('portainer', null);
  const all = new Map(store.read('servers', []).map((settings) => [settings.id, makeConnection(settings)]));

  const pending = new Map(); // public key -> what probe offered
  // The same machine gets its ID back, and no other ever does.
  const retired = () => store.read('retired', []).map((one) => (typeof one === 'string' ? { id: one } : one));
  const retire = ({ id, hostKey }) => store.write('retired', [...retired().filter((one) => one.id !== id), { id, hostKey }]);
  const idFor = (name, hostKey) => {
    const before = retired().find((one) => one.hostKey === hostKey && !all.has(one.id));
    return before?.id ?? newId(name, [...all.keys(), ...retired().map((one) => one.id)]);
  };

  return {
    list: () => [...all.values()],
    get: (id) => all.get(id) ?? null,
    async probe(body) {
      const where = place(body);
      const [certificate, hostKey] = await Promise.all([certificateOf(where.url), hostKeyOf(where.host, where.port)]);
      const pair = newKey();
      const publicKey = pair.public.trim();
      for (const [key, { at }] of pending) if (now() - at > PENDING) pending.delete(key);
      pending.set(publicKey, { host: where.host, port: where.port, key: pair.private, at: now() });
      return { ...where, certificate, hostKey, publicKey, command: invite(publicKey, new Date(now() + LASTS)) };
    },
    // With the `id` of a server it is connected again; without one, it is a new server. Another machine
    // in the place of one gets an ID of its own: nothing asked for the old one, or known about it, is for the new one.
    // `still()` fails if the change must not be done after all: getting there takes a while.
    async connect(body, still = () => {}) {
      const where = place(body);
      if (body.id !== undefined && !(typeof body.id === 'string' && ID.test(body.id) && all.has(body.id))) throw new Problem(404, 'There is no such server.');
      const offered = pending.get(text(body.publicKey, 'key'));
      if (!offered || now() - offered.at > PENDING || offered.host !== where.host || offered.port !== where.port) throw new Problem(400, 'That key is not valid any more. Start again with the address.');
      const [certificate, hostKey] = [text(body.certificate, 'certificate'), text(body.hostKey, 'SSH identity')];
      const twin = [...all.values()].find((c) => c.id !== body.id && c.settings().hostKey === hostKey);
      if (twin) throw new Problem(409, `That server is already connected, as ${twin.name()}.`);
      if ((await certificateOf(where.url)).fingerprint !== certificate) throw new Problem(503, 'Proxmox shows a different certificate than the one you confirmed.');
      const made = await install({ host: where.host, port: where.port, key: offered.key, publicKey: body.publicKey, fingerprint: hostKey });
      const trial = makePve({ url: where.url, token: made.token, fingerprint: certificate });
      try {
        const [nodes, permissions] = await Promise.all([trial.get('/nodes'), trial.get('/access/permissions')]);
        still();
        const old = all.get(body.id);
        const same = old?.settings().hostKey === hostKey;
        const plain = nodes.length === 1 ? nodes[0].node : where.host;
        // Two servers may say the same name, and a person has to tell them apart.
        const name = distinct(plain, where.host, [...all.values()].filter((c) => c !== old).map((c) => c.name()));
        const id = same ? body.id : idFor(plain, hostKey);
        if (old && !same) retire(old.settings()); // an address of the old one never leads to another
        pending.delete(body.publicKey);
        const settings = { id, ...where, name, certificate, hostKey, key: made.key, token: made.token };
        store.write('servers', old ? [...all.values()].map((c) => (c === old ? settings : c.settings())) : [...[...all.values()].map((c) => c.settings()), settings]);
        if (same) old.open(settings);
        else {
          all.set(id, makeConnection(settings));
          if (old) {
            all.delete(old.id);
            old.close();
          }
        }
        const extra = extraPermissions(permissions);
        return { ok: true, id, name, warnings: extra.length ? [`The console's token can do more than it needs: ${extra.join(', ')}.`] : [] };
      } finally {
        trial.close();
      }
    },
    remove(id) {
      const old = all.get(id);
      retire(old.settings());
      store.write('servers', [...all.values()].filter((c) => c !== old).map((c) => c.settings()));
      all.delete(id);
      old.close();
    },
    close() {
      for (const connection of all.values()) connection.close();
    },
  };
}
