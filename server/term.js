// The console of a container: a bridge between the page's WebSocket and Proxmox's terminal.
// Adapted from Tandem (MIT, https://github.com/serversathome/tandem).
import { STATUS_CODES } from 'node:http';
import WebSocket, { WebSocketServer } from 'ws';
import { Problem } from './errors.js';
import { hostAllowed, sameOrigin } from './guard.js';
import { trusted } from './pve.js';

const PATH = /^\/api\/servers\/([a-z][a-z0-9-]{0,31})\/apps\/([1-9]\d{2,8})\/console$/;
const MESSAGE = 64 * 1024; // the largest one from the page; Proxmox takes frames up to 128 KiB
const HIGH = 1 << 20; // bytes waiting for one side before the other is no longer read
const LOW = 1 << 18;
const CLOSING = 2000; // for a closing handshake nobody answers
// How dtach, which Proxmox runs the shell in, says that the shell ended. Proxmox's termproxy often misses that end
// and keeps the connection open, so these last words are the only sign of it.
const ENDED = /\x1b\[999H\r\n\[EOF - dtach terminating\]\r\n(\x1b\[\?25h)?$/;
const LAST = 64; // bytes, enough for those words
const EVERY = { keepAlive: 30000, ping: 30000, session: 30000, connect: 30000 };

// Messages of our own only: another error may carry the address, and the ticket is in it.
const explain = (e) => (e instanceof Problem ? e.message : 'The console could not be opened.');

function refuse(socket, status) {
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}

// Whoever reads slowly slows the other side down, instead of filling the memory.
function relay(from, to, data) {
  to.send(data, { binary: true }, () => {
    if (from.isPaused && to.bufferedAmount <= LOW) from.resume();
  });
  if (to.bufferedAmount > HIGH) from.pause();
}

function resizeOf(data) {
  let size;
  try {
    size = JSON.parse(data)?.resize;
  } catch {
    return null;
  }
  const good = Array.isArray(size) && size.length === 2 && size.every((n) => Number.isInteger(n) && n >= 1 && n <= 1000);
  return good ? size : null;
}

async function connect(pve, vmid, isOver) {
  const { user, ticket, port } = await pve.termproxy(vmid);
  if (isOver()) return null;
  // The certificate is checked first; ws then speaks over that same connection.
  const socket = await trusted(pve.url, pve.fingerprint, { ALPNProtocols: ['http/1.1'] });
  if (isOver()) {
    socket.destroy();
    return null;
  }
  const url = new URL(`/api2/json/nodes/localhost/lxc/${vmid}/vncwebsocket?${new URLSearchParams({ port, vncticket: ticket })}`, pve.url);
  url.protocol = 'wss:';
  const up = new WebSocket(url, ['binary'], {
    createConnection: () => socket,
    headers: { Authorization: `PVEAPIToken=${pve.token}` },
    perMessageDeflate: false, // Proxmox knows no compression
    closeTimeout: CLOSING,
  });
  return { up, hello: `${user}:${ticket}\n` };
}

export function attachConsole(server, { auth, allowedHosts, proxmox, log, limit = 8, every = {} }) {
  const wait = { ...EVERY, ...every };
  const wss = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: MESSAGE, closeTimeout: CLOSING });
  const open = new Set(); // how to end each console

  const isAdmin = (req) => {
    try {
      return auth.user(req)?.role === 'admin';
    } catch {
      return false; // when in doubt, the console ends
    }
  };

  function bridge(page, req, user, id, vmid) {
    const server = proxmox(id);
    let up = null;
    let ready = null; // when Proxmox accepted the ticket
    let over = false;
    let alive = true;
    let size = null; // sent by the page before Proxmox was ready
    let early = [];
    let answer = Buffer.alloc(0);
    let last = Buffer.alloc(0); // of the output, which may cut those words anywhere
    const timers = [];
    const repeat = (ms, what) => timers.push(setInterval(what, ms));
    const note = (what, more) => log({ t: new Date().toISOString(), console: what, server: id, vmid, user: user.name, from: req.socket.remoteAddress, ...more });
    const tell = (state, message) => {
      if (page.readyState === WebSocket.OPEN) page.send(JSON.stringify({ state, message }));
    };

    function end(state, message, detail) {
      if (over) return;
      over = true;
      open.delete(end);
      timers.forEach(clearInterval);
      early = [];
      if (ready) note('close', { seconds: Math.round((Date.now() - ready) / 1000) });
      else if (state === 'error') note('failed', { reason: message, ...detail });
      tell(state, message);
      for (const side of [page, up]) {
        if (side?.isPaused) side.resume(); // paused, it would not see the other one close
      }
      page.close();
      if (up?.readyState === WebSocket.CONNECTING) up.terminate();
      else up?.close();
    }
    open.add(end);

    const resize = ([cols, rows]) => up.send(`1:${cols}:${rows}:`);
    const input = (data) => relay(page, up, Buffer.concat([Buffer.from(`0:${data.length}:`), data])); // bytes, not characters
    const usable = () => ready && up.readyState === WebSocket.OPEN;

    page.on('message', (data, binary) => {
      if (over) return;
      if (!binary) {
        const wanted = resizeOf(data);
        if (wanted && usable()) resize(wanted);
        else if (wanted && !ready) size = wanted;
      } else if (data.length && usable()) input(data);
      else if (data.length && !ready && early.reduce((sum, d) => sum + d.length, data.length) <= MESSAGE) early.push(data);
    });
    page.on('pong', () => { alive = true; });
    page.on('error', () => end('closed', 'The page sent something that is not valid.')); // such as a message too large
    page.on('close', () => end('closed', 'The page left.'));

    repeat(wait.ping, () => {
      if (!alive) {
        end('closed', 'The page does not answer.');
        return page.terminate();
      }
      alive = false;
      page.ping();
    });
    repeat(wait.session, () => {
      if (!isAdmin(req)) end('closed', 'Your session ended. Sign in again.');
      else if (!server || proxmox(id) !== server || !server.mayStay(vmid)) end('closed', 'Nucleus no longer manages this container.');
    });
    const deadline = setTimeout(() => end('error', 'Proxmox took too long to open the console.'), wait.connect);
    timers.push(deadline);

    function output(data) {
      relay(up, page, data);
      last = Buffer.concat([last, data.subarray(-LAST)]).subarray(-LAST);
      if (ENDED.test(last.toString('latin1'))) end('closed', 'The console ended.');
    }

    function fromProxmox(data) {
      if (over) return;
      if (ready) return output(data);
      answer = Buffer.concat([answer, data]);
      if (answer.length < 2) return;
      if (answer.subarray(0, 2).toString() !== 'OK') return end('error', 'Proxmox did not accept the console\'s ticket.');
      clearTimeout(deadline);
      ready = Date.now();
      note('open');
      tell('ready', 'Connected.');
      if (size) resize(size);
      early.splice(0).forEach(input);
      if (answer.length > 2) output(answer.subarray(2));
      answer = null;
    }

    (async () => {
      if (open.size > limit) throw new Problem(429, 'There are too many consoles open. Close one first.');
      if (!server) throw new Problem(404, 'There is no such server.');
      const client = server.pve();
      const why = await server.mayOpen(vmid);
      if (why) throw new Problem(409, why);
      if (over) return;
      if (proxmox(id) !== server) throw new Problem(409, 'That server is being removed.');
      const made = await connect(client, vmid, () => over);
      if (!made) return;
      up = made.up;
      up.on('open', () => {
        up.send(made.hello);
        repeat(wait.keepAlive, () => up.readyState === WebSocket.OPEN && up.send('2'));
      });
      up.on('message', fromProxmox);
      up.on('error', () => end('error', ready ? 'The connection to Proxmox was lost.' : 'Proxmox refused to open the console.'));
      up.on('close', () => (ready ? end('closed', 'The console ended.') : end('error', 'Proxmox closed the console before it started.')));
    })().catch((e) => end('error', explain(e), e instanceof Problem ? {} : { error: e.code || e.name }));
  }

  function onUpgrade(req, socket, head) {
    socket.on('error', () => socket.destroy()); // it may be gone before the answer
    if (!hostAllowed(req, allowedHosts)) return refuse(socket, 421);
    const [, id, vmid] = PATH.exec(req.url.split('?')[0]) ?? [];
    if (!vmid) return refuse(socket, 404);
    // Browsers always send Origin here, and no other header of ours can be asked for.
    if (!req.headers.origin || !sameOrigin(req)) return refuse(socket, 403);
    let user;
    try {
      user = auth.user(req);
    } catch {
      return refuse(socket, 500);
    }
    if (!user) return refuse(socket, 401);
    if (user.role !== 'admin') return refuse(socket, 403);
    wss.handleUpgrade(req, socket, head, (page) => bridge(page, req, user, id, Number(vmid)));
  }
  server.on('upgrade', onUpgrade);

  return {
    close() {
      server.off('upgrade', onUpgrade);
      for (const end of [...open]) end('closed', 'Nucleus is stopping.');
    },
  };
}
