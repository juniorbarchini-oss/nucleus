// The Proxmox server: its settings, and the open links to it.
import { Problem } from './errors.js';
import { hostKeyOf, install, makeHostLink } from './hostlink.js';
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

export function makeConnection({ store }) {
  let settings = store.read('server', null);
  // Versions before 1.0.5 could also read Portainer: its key is not kept.
  if (store.read('portainer', null)) store.write('portainer', null);
  let pve = null;
  let link = null;
  function open() {
    pve?.close();
    link?.close();
    pve = settings && makePve({ url: settings.url, token: settings.token, fingerprint: settings.certificate });
    link = settings && makeHostLink({ host: settings.host, port: settings.port, key: settings.key, fingerprint: settings.hostKey });
  }
  open();

  return {
    pve: () => pve,
    link: () => link,
    name: () => settings?.name ?? null,
    server: () => settings && { name: settings.name, url: settings.url, host: settings.host, port: settings.port, certificate: settings.certificate, hostKey: settings.hostKey },
    async probe(body) {
      const where = place(body);
      const [certificate, hostKey] = await Promise.all([certificateOf(where.url), hostKeyOf(where.host, where.port)]);
      return { ...where, certificate, hostKey };
    },
    async connect(body) {
      const where = place(body);
      const password = text(body.password, 'password');
      const [certificate, hostKey] = [text(body.certificate, 'certificate'), text(body.hostKey, 'SSH identity')];
      if ((await certificateOf(where.url)).fingerprint !== certificate) throw new Problem(503, 'Proxmox shows a different certificate than the one you confirmed.');
      const made = await install({ host: where.host, port: where.port, password, fingerprint: hostKey });
      const trial = makePve({ url: where.url, token: made.token, fingerprint: certificate });
      try {
        const [nodes, permissions] = await Promise.all([trial.get('/nodes'), trial.get('/access/permissions')]);
        settings = { ...where, name: nodes.length === 1 ? nodes[0].node : where.host, certificate, hostKey, key: made.key, token: made.token };
        store.write('server', settings);
        open();
        const extra = extraPermissions(permissions);
        return { ok: true, name: settings.name, warnings: extra.length ? [`The console's token can do more than it needs: ${extra.join(', ')}.`] : [] };
      } finally {
        trial.close();
      }
    },
    close() {
      pve?.close();
      link?.close();
    },
  };
}
