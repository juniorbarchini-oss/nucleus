// The whole console, with fake machines behind it, for the tests.
import assert from 'node:assert/strict';
import { makeConsole } from '../console.js';
import { fakePve, fakeSsh } from './fakes.js';
import { folder, start } from './helper.js';

export const DIGEST = `sha256:${'a'.repeat(64)}`;
export const ID = 'abcdefghij';

// The console connected to a fake Proxmox and a fake host program, through its real first setup.
export const machines = new Map(); // SSH port -> that machine
export async function machine(t, dir, node = 'pve1') {
  const pve = await fakePve(t, dir, {
    'GET /version': { version: '9.3.1' }, 'GET /access/permissions': { '/': { 'VM.Audit': 1 } },
    'GET /nodes': [{ node }],
    'GET /nodes/localhost/status': { cpu: 0.1, cpuinfo: { cpus: 8 }, loadavg: ['1', '1', '1'], memory: { used: 1, total: 2 }, uptime: 5 },
    'GET /nodes/localhost/storage': [{ storage: 'hdd2', type: 'lvmthin', active: 1, used: 1, total: 10, avail: 9, content: 'rootdir,images' }, { storage: 'pbs', type: 'pbs', active: 1, used: 1, total: 10, avail: 9, content: 'backup' }],
    'GET /nodes/localhost/network': [{ iface: 'vmbr0', cidr: '192.0.2.5/24', gateway: '192.0.2.1' }, { iface: 'vmbr1' }],
    'GET /cluster/resources': [{ vmid: 100 }, { vmid: 9900 }, { vmid: 9901 }],
    'GET /nodes/localhost/lxc': [{ vmid: 9901, name: 'lab', status: 'running', tags: 'oci' }],
    'GET /nodes/localhost/lxc/9901/config': { net0: 'ip=192.0.2.9/24' }, 'GET /nodes/localhost/lxc/9901/rrddata': [],
    'POST /nodes/localhost/lxc/9901/status/reboot': 'UPID',
  });
  const lab = { vmid: 9901, uid: 'u1', name: 'lab', image: 'docker.io/x/lab', running: true, tag: '1', digest: DIGEST, operation: null, health: { type: 'running' }, ephemeral: [] };
  const op = { id: ID, kind: 'update', vmid: 9901, name: 'lab', tag: '2', created: '', step: 'cleanup', outcome: 'updated', detail: '', resolved: false };
  const got = [];
  const answers = {
    apps: () => ({ apps: [lab], only: '9900-9999' }), disks: () => ({ disks: {} }), latest: () => ({ latest: {} }), candidates: () => ({ candidates: [] }),
    operations: () => ({ operations: [op] }), status: () => op, events: () => ({ events: [{ n: 1, t: '', step: 'check', kind: 'step', text: '' }] }),
    tags: () => ({ tags: ['1', '1.0', '2.0', '1.5'] }), backups: () => ({ backups: [] }), variables: () => ({ revision: 'r', env: { A: 'hunter22' }, image: [] }),
    check: () => ({ vmid: 9901, tag: '2', digest: DIGEST, update: true, problems: [] }), inspect: () => ({ image: 'x' }),
    enroll: () => ({ vmid: 9901 }), unlist: () => ({ vmid: 9901, listed: false }),
  };
  const ssh = await fakeSsh(t, {
    async command(command, input, _channel, state) {
      if (command.startsWith('sh -c') && !command.includes('install.sh')) return ''; // it takes the key of the command out
      if (command.startsWith('sh -c')) {
        state.allowed = /ssh-ed25519 \S+/.exec(command)[0];
        return '{"token": "oci-console@pve!console=token-secret"}\n';
      }
      const [verb, ...args] = command.split(' ');
      got.push([verb, args, input ? JSON.parse(input) : undefined]);
      if (verb === 'follow') return '';
      return `${JSON.stringify(answers[verb] ? await answers[verb](...args) : { operation: args.at(-1) })}\n`;
    },
  });
  machines.set(ssh.port, ssh);
  return { pve, ssh, got, answers, lab, place: { url: pve.url, host: '127.0.0.1', port: ssh.port } };
}
export async function connected(t, options = {}) {
  const dir = folder(t);
  const one = await machine(t, dir);
  const logs = [];
  let console_;
  const c = await start(t, { dir, log: (l) => logs.push(l), extend: (app_, parts) => { console_ = makeConsole(app_, { ...parts, tick: 20, ...options }); }, servers: () => console_?.servers() ?? [] });
  t.after(() => console_.close());
  const cookie = await c.setup();
  const api = (method, url, body) => c.call(method, url, { body, cookie });
  return { ...c, ...one, api, cookie, logs, dir, console: console_ };
}
// What a person does: looks, pastes the command on the server, and connects.
export async function join(c, place, more = {}) {
  const { body: seen } = await c.api('POST', '/api/servers/probe', place);
  machines.get(place.port).state.allowed = seen.publicKey;
  return c.api('POST', '/api/servers', { ...place, certificate: seen.certificate.fingerprint, hostKey: seen.hostKey, publicKey: seen.publicKey, ...more });
}
export async function withServer(t, options) {
  const c = await connected(t, options);
  const made = await join(c, c.place);
  assert.equal(made.status, 200, made.text);
  c.made = made.body;
  c.got.length = 0;
  return c;
}
