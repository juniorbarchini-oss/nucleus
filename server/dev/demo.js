// The whole console against a simulated Proxmox: node dev/demo.js [port] [folder with the built pages]
// Admin: admin / demo-password. The host is already connected. Nothing real is touched.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { makeAuth } from '../auth.js';
import { makeConsole } from '../console.js';
import { makeApp } from '../index.js';
import { makeStore } from '../store.js';
import { attachConsole } from '../term.js';
import { fakePve, fakeSsh } from '../test/fakes.js';

const [port = 8099, web] = process.argv.slice(2);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oci-console-demo-'));
const ending = [() => fs.rmSync(dir, { recursive: true, force: true })];
const t = { after: (f) => ending.push(f) };

const host = spawn('python3', ['-m', 'tests.demo'], { cwd: path.join(HERE, '../../host'), stdio: ['pipe', 'pipe', 'inherit'] });
ending.push(() => host.stdin.end());
const waiting = new Map();
let count = 0;
const ready = new Promise((done) => {
  readline.createInterface({ input: host.stdout }).on('line', (text) => {
    const { id, line, exit, ready: up } = JSON.parse(text);
    if (up) return done();
    const channel = waiting.get(id);
    if (!channel?.writable) return undefined;
    if (line !== undefined) return channel.write(line);
    waiting.delete(id);
    channel.exit(exit);
    return channel.end();
  });
});
await ready;

const GiB = 1024 ** 3;
const answers = {
  'GET /version': { version: '9.3.1' }, 'GET /nodes': [{ node: 'demo' }], 'GET /cluster/status': [{ type: 'node', name: 'demo', local: 1 }], 'GET /access/permissions': { '/': { 'VM.Audit': 1 } },
  'GET /nodes/localhost/storage': [
    { storage: 'hdd2', type: 'lvmthin', active: 1, used: 40 * GiB, total: 100 * GiB, avail: 60 * GiB, content: 'rootdir,images' },
    { storage: 'pbs', type: 'pbs', active: 1, used: 180 * GiB, total: 200 * GiB, avail: 20 * GiB, content: 'backup' }],
  'GET /nodes/localhost/network': [{ iface: 'vmbr0', cidr: '192.0.2.5/24', gateway: '192.0.2.1' }],
  'GET /cluster/resources': [{ vmid: 9901 }, { vmid: 9902 }],
  'GET /nodes/localhost/lxc/9901/config': { net0: 'name=eth0,bridge=vmbr0,gw=192.0.2.1,hwaddr=BC:24:11:00:00:01,ip=192.0.2.10/24' },
  'GET /nodes/localhost/lxc/9902/config': { net0: 'name=eth0,bridge=vmbr0,gw=192.0.2.1,ip=192.0.2.11/24' },
};
for (const vmid of [9901, 9902]) {
  answers[`GET /nodes/localhost/lxc/${vmid}/rrddata`] = Array.from({ length: 70 }, (_, i) => ({
    time: Math.floor(Date.now() / 1000) - (70 - i) * 1200, ...(i > 20 && i < 26 ? {} : { cpu: 0.02 + 0.02 * Math.sin(i / 5), mem: 40e6 + 5e6 * Math.sin(i / 9), maxmem: 128 << 20, netin: 900 * (i % 7), netout: 300 * (i % 5), disk: 57e6 + i * 1e5 }) }));
  for (const action of ['start', 'stop', 'shutdown', 'reboot']) answers[`POST /nodes/localhost/lxc/${vmid}/status/${action}`] = 'UPID';
  answers[`POST /nodes/demo/lxc/${vmid}/termproxy`] = { user: 'demo', ticket: 'ticket', port: 5900 };
}
let traffic = 1e6;
const live = setInterval(() => {
  traffic += 20000 + Math.random() * 30000;
  answers['GET /nodes/localhost/status'] = { cpu: 0.1 + Math.random() / 10, cpuinfo: { cpus: 8 }, loadavg: ['0.78', '0.64', '0.59'], memory: { used: 30 * GiB, total: 62 * GiB }, uptime: 3628800 };
  answers['GET /nodes/localhost/lxc'] = [
    { vmid: 9901, name: 'demo', status: 'running', mem: 41e6, maxmem: 128 << 20, cpu: 0.01, cpus: 1, uptime: 86400, netin: traffic, netout: traffic / 2, tags: 'oci' },
    { vmid: 9902, name: 'not-adopted', status: 'stopped', mem: 0, maxmem: 256 << 20, cpu: 0, cpus: 1, uptime: 0, netin: 0, netout: 0, tags: 'oci' }];
}, 1000);
ending.push(() => clearInterval(live));
await new Promise((done) => setTimeout(done, 1100));
const pve = await fakePve(t, dir, answers);
const shells = new WebSocketServer({ noServer: true });
pve.server.on('upgrade', (req, socket, head) => shells.handleUpgrade(req, socket, head, (ws) => {
  ws.once('message', () => {
    ws.send(Buffer.from('OK'));
    ws.send(Buffer.from('demo:/# '));
    ws.on('message', (m) => { const found = /^0:\d+:([\s\S]*)$/.exec(m.toString()); if (found) ws.send(Buffer.from(found[1].replace(/\r/g, '\r\ndemo:/# '))); });
  });
}));
const ssh = await fakeSsh(t, {
  open: true,
  command(command, input, channel, state) {
    if (command.startsWith('sh -c') && !command.includes('install.sh')) return '';
    if (command.startsWith('sh -c')) {
      state.allowed = /ssh-ed25519 \S+/.exec(command)[0];
      return '{"token": "oci-console@pve!console=demo"}\n';
    }
    const id = ++count;
    waiting.set(id, channel);
    host.stdin.write(`${JSON.stringify({ id, command, stdin: input })}\n`);
    return null;
  },
});

const store = makeStore(path.join(dir, 'data'));
const auth = makeAuth({ store });
let parts;
const app = makeApp({ store, auth, ...(web ? { web: path.resolve(web) } : {}), servers: () => parts.servers(), extend: (a, given) => { parts = makeConsole(a, given); } });
attachConsole(app.server, { auth, proxmox: parts.proxmox, log: () => {} });
const place = { url: pve.url, port: ssh.port };
if (!process.env.FRESH) {
  await auth.setup({ headers: {}, socket: {} }, { setHeader() {} }, { name: 'admin', password: 'demo-password' });
  const seen = await parts.connections.probe(place);
  await parts.connect({ ...place, certificate: seen.certificate.fingerprint, hostKey: seen.hostKey, publicKey: seen.publicKey });
}
app.server.listen(Number(port), '127.0.0.1', () => console.log(`Demo on http://127.0.0.1:${port} (Proxmox ${pve.url}, SSH ${ssh.port}; there is nothing to paste: every key of the first setup gets in)`));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    app.close();
    parts.close();
    for (const end of ending.reverse()) await Promise.race([end(), new Promise((done) => setTimeout(done, 500))]);
    process.exit(0);
  });
}
