// A Docker host for the tests: its API behind SSH, and the answers to its commands.
import http from 'node:http';
import net from 'node:net';
import { makeDockerLink } from '../docker/link.js';
import { newKey } from '../ssh.js';
import { fakeSsh } from './fakes.js';

// answers['GET /containers/json'] is a value, or a function (url, body) that gives it;
// {status, message} is an error and a Buffer goes as it is. commands(text, input) answers the rest.
export async function fakeDocker(t, answers = {}, { commands = () => '', ...options } = {}) {
  const seen = [];
  const web = http.createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const url = new URL(req.url, 'http://docker');
    seen.push(`${req.method} ${req.url}`);
    let answer = answers[`${req.method} ${decodeURIComponent(url.pathname)}`];
    if (typeof answer === 'function') answer = await answer(url, body, res);
    if (res.headersSent) return;
    if (answer === undefined) answer = { status: 404, message: 'No such container' };
    res.statusCode = answer?.message ? answer.status : answer === null ? 204 : 200;
    res.end(Buffer.isBuffer(answer) ? answer : answer === null ? '' : JSON.stringify(answer));
  });
  await new Promise((done) => web.listen(0, '127.0.0.1', done));
  t.after(() => { web.closeAllConnections(); web.close(); });
  const ssh = await fakeSsh(t, {
    command: commands,
    raw(text, channel, state) {
      if (text !== "'docker' 'system' 'dial-stdio'") return false;
      (state.channels ??= new Set()).add(channel);
      channel.stderr.write('a warning of the shell\n');
      const socket = net.connect(web.address().port, '127.0.0.1');
      socket.on('error', () => channel.end());
      channel.pipe(socket).pipe(channel);
      return true;
    },
    ...options,
  });
  const pair = newKey();
  ssh.state.allowed = pair.public;
  const where = { address: '127.0.0.1', port: ssh.port, key: pair.private, fingerprint: ssh.fingerprint };
  return { ssh, seen, answers, where, pair };
}

export async function linkedDocker(t, answers, options) {
  const fake = await fakeDocker(t, answers, options);
  const link = makeDockerLink({ ...fake.where, retry: 20 });
  t.after(() => link.close());
  return { ...fake, link };
}

// What a host says of itself.
export const MACHINE = `cpu  100 0 100 700 100 0 0 0 50 0
cpu  130 0 120 740 110 0 0 0 90 0
cores 4
uptime 7260.55
load 0.10 0.20 0.30
MemTotal:           8000 kB
MemAvailable:       6000 kB
os Debian GNU/Linux 13 (trixie)
disk /dev/sda1 1000 400 600 40% /
disk /dev/sda1 1000 400 600 40% /var/lib/docker
disk /dev/sdb1 5000 100 4900 2% /mnt/my files
`;
