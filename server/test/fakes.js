// A small Proxmox API over HTTPS and an SSH host, for the tests.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import ssh2 from 'ssh2';
import { newKey } from '../hostlink.js';

export function certificate(dir, name = 'a') {
  const [key, cert] = ['key', 'crt'].map((x) => path.join(dir, `${name}.${x}`));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=pve', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

export async function fakePve(t, dir, answers = {}, port = 0, name = 'a') {
  const seen = [];
  const server = https.createServer(certificate(dir, name), async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const url = new URL(req.url, 'https://pve');
    const what = url.pathname.replace('/api2/json', '');
    seen.push({ method: req.method, path: what, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization, body });
    const answer = answers[`${req.method} ${what}`];
    res.statusCode = answer === undefined ? 404 : answer.status || 200;
    if (answer?.status) res.statusMessage = answer.message;
    res.end(JSON.stringify({ data: answer?.status ? null : answer }));
  });
  const sockets = new Set();
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((done) => server.listen(port, '127.0.0.1', done));
  const close = () => new Promise((done) => { for (const s of sockets) s.destroy(); server.close(done); });
  t.after(close);
  return { server, url: `https://127.0.0.1:${server.address().port}`, port: server.address().port, seen, answers, close };
}

export const hostKey = () => newKey().private;

// command(text, stdin, channel, state) answers each request: a string, or anything it writes itself.
// raw(text, channel, state) may take a request for itself, to talk both ways at once.
export async function fakeSsh(t, { key = hostKey(), port = 0, open = false, command, raw = () => false, files = {} }) {
  const state = { allowed: null, commands: [], connections: new Set(), files };
  const server = new ssh2.Server({ hostKeys: [key] }, (client) => {
    state.connections.add(client);
    client.on('error', () => {});
    client.on('close', () => state.connections.delete(client));
    client.on('authentication', (ctx) => {
      if (ctx.method === 'publickey' && open && !state.allowed) return ctx.accept(); // the command was pasted
      if (ctx.method === 'publickey' && state.allowed && ctx.key.data.equals(ssh2.utils.parseKey(state.allowed).getPublicSSH())
        && (!ctx.signature || ssh2.utils.parseKey(state.allowed).verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true)) return ctx.accept();
      return ctx.reject(['publickey']);
    });
    client.on('session', (accept) => {
      const session = accept();
      session.on('exec', (ok, _no, info) => {
        const channel = ok();
        state.commands.push(info.command);
        channel.on('error', () => {});
        if (raw(info.command, channel, state)) return;
        let input = '';
        channel.on('data', (d) => { input += d; });
        channel.on('end', async () => {
          const out = await command(info.command, input, channel, state);
          if (typeof out === 'string') { channel.write(out); channel.exit(out.includes('"error"') ? 1 : 0); channel.end(); }
          else if (out) { channel.write(out.out); channel.exit(out.code); channel.end(); }
        });
      });
    });
  });
  await new Promise((done) => server.listen(port, '127.0.0.1', done));
  const close = () => new Promise((done) => { for (const c of state.connections) c.end(); server.close(done); });
  t.after(close);
  const hash = crypto.createHash('sha256').update(ssh2.utils.parseKey(key).getPublicSSH()).digest('base64').replace(/=+$/, '');
  return { state, port: server.address().port, fingerprint: `SHA256:${hash}`, key, close };
}
