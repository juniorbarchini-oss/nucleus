// Signs in to a host over SSH, checking its identity, and runs commands there.
import crypto from 'node:crypto';
import ssh2 from 'ssh2';
import { Problem } from './errors.js';

const LIMIT = 16 << 20;
const print = (key) => `SHA256:${crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
// ssh2 drops a leading zero byte, so 1 key in 256 comes out broken: only a readable one is good.
export function newKey(generate = () => ssh2.utils.generateKeyPairSync('ed25519', { comment: 'oci-console' })) {
  for (;;) {
    const pair = generate();
    if (!(ssh2.utils.parseKey(pair.private) instanceof Error) && !(ssh2.utils.parseKey(pair.public) instanceof Error)) return pair;
  }
}

// Only codes: the message may carry words of the other side.
const silent = (e) => `The host does not answer over SSH (${e.code || e.level || 'unknown error'}).`;

export function connect({ host, port = 22, username = 'root', key, password, fingerprint, refused = 'The host no longer accepts the console\'s key. Install the program again in Settings.' }) {
  return new Promise((resolve, reject) => {
    const client = new ssh2.Client();
    let other = false;
    client.on('ready', () => resolve(client));
    client.on('error', (e) => {
      if (other) return reject(new Problem(503, 'The host shows a different SSH identity than the one you confirmed. If you reinstalled it, confirm the new one in Settings.'));
      if (e.level === 'client-authentication') return reject(new Problem(password ? 400 : 503, password ? 'The host did not accept that password for root.' : refused));
      reject(new Problem(503, silent(e)));
    });
    // The library says nothing else when the host hangs up halfway through the sign-in.
    client.on('close', () => reject(new Problem(503, 'The host closed the connection before signing in.')));
    client.on('keyboard-interactive', (_n, _i, _l, prompts, finish) => finish(prompts.map(() => password)));
    client.connect({
      host, port, username, privateKey: key, password, tryKeyboard: !!password, readyTimeout: 10000, keepaliveInterval: 15000, keepaliveCountMax: 3,
      hostVerifier: (found) => { other = print(found) !== fingerprint; return !other; },
    });
  });
}

// The host's SSH identity, without signing in. A person confirms it once.
export function hostKeyOf(host, port = 22) {
  return new Promise((resolve, reject) => {
    const client = new ssh2.Client();
    client.on('error', (e) => reject(new Problem(503, silent(e))));
    client.connect({ host, port, username: 'root', readyTimeout: 10000, hostVerifier: (found) => { resolve(print(found)); return false; } });
  });
}

export function execute(client, command, input, { onData, patience, onLate } = {}) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const fail = (e) => { clearTimeout(timer); client.off('close', lost); reject(e); };
    const lost = () => fail(new Problem(503, 'The connection to the host dropped.'));
    if (patience) {
      timer = setTimeout(() => {
        fail(new Problem(503, 'The host took too long to answer.'));
        onLate();
      }, patience);
    }
    client.once('close', lost);
    client.exec(command, (error, channel) => {
      if (error) return lost();
      const chunks = [];
      let size = 0;
      channel.on('data', (d) => {
        if (onData) {
          try {
            return onData(d);
          } catch {
            channel.close();
            return fail(new Problem(503, 'The host sent something that could not be read.'));
          }
        }
        size += d.length;
        if (size > LIMIT) channel.close();
        else chunks.push(d);
      });
      channel.stderr.on('data', (d) => { if (!onData && chunks.length < 200) chunks.push(d); });
      channel.on('close', (code) => { clearTimeout(timer); client.off('close', lost); resolve({ code, out: Buffer.concat(chunks).toString('utf8') }); });
      channel.on('error', lost);
      channel.end(input);
    });
  });
}

// One connection for everybody, made when it is needed and again after it drops.
export function hold(where, sign = connect) {
  let connection = null;
  let closed = false;
  const drop = () => {
    connection?.then((c) => c.end(), () => {});
    connection = null;
  };
  return {
    client() {
      if (closed) return Promise.reject(new Problem(503, 'The connection to the host is closed.'));
      if (!connection) {
        const mine = sign(where).then((c) => {
          for (const over of ['end', 'close']) c.on(over, () => { if (connection === mine) connection = null; });
          return c;
        });
        connection = mine;
        mine.catch(() => { if (connection === mine) connection = null; });
      }
      return connection;
    },
    drop,
    close() {
      closed = true;
      drop();
    },
  };
}

// A program of ours on the host, which answers with one line of JSON. `command` turns the
// words into what the shell gets, and may prepare the host first.
export function program(connection, command, { retry = 1000, patience = 120000, limit = (work) => work(), broken }) {
  let closed = false;
  function words(verb, args) {
    if (![verb, ...args].every((a) => /^[\x21-\x7e]+$/.test(String(a ?? '')))) throw new Problem(400, 'A value of the request is not valid.');
    return [verb, ...args].map(String);
  }
  async function send(verb, args, input, options) {
    const line = words(verb, args);
    const client = await connection.client();
    return execute(client, await command(line, client), input, options);
  }

  const ask = (verb, args = [], input = undefined, wait = patience) => limit(async () => {
    const { out } = await send(verb, args, input === undefined ? '' : JSON.stringify(input), {
      patience: wait,
      onLate: connection.drop, // the next request starts with a new connection
    });
    let answer;
    try {
      answer = JSON.parse(out);
    } catch {
      throw new Problem(502, broken);
    }
    if (answer.error) throw new Problem(409, answer.error);
    return answer;
  });

  // Every event once and in order, across lost connections, until the operation has an outcome.
  async function follow(op, from, onEvent) {
    let next = from;
    while (!closed) {
      try {
        let rest = Buffer.alloc(0);
        await send('follow', [op, next], '', { onData: (data) => {
          rest = Buffer.concat([rest, data]);
          for (let end = rest.indexOf(10); end >= 0; end = rest.indexOf(10)) {
            const event = JSON.parse(rest.subarray(0, end));
            rest = rest.subarray(end + 1);
            if (event.n >= next) {
              next = event.n + 1;
              onEvent(event);
            }
          }
        } });
        const status = await ask('status', [op]);
        if (status.outcome) return status;
      } catch (e) {
        if (e.status === 409) throw e;
      }
      await new Promise((done) => setTimeout(done, retry));
    }
    return null;
  }

  return { ask, follow, close() { closed = true; } };
}

// The words of a command, safe for the shell of the other side.
export function quote(args) {
  return args.map((arg) => {
    const text = String(arg);
    if (/[\0\r\n]/.test(text)) throw new Problem(400, 'A value of the request is not valid.');
    return `'${text.replaceAll("'", "'\\''")}'`;
  }).join(' ');
}
