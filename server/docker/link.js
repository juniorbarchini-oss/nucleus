// One Docker host. Nothing runs there for the console: it signs in over SSH and talks to
// the Docker that is already there, through `docker system dial-stdio`.
import http from 'node:http';
import { Duplex } from 'node:stream';
import { Problem } from '../errors.js';
import { limit } from '../limit.js';
import { connect, execute, hold, program, quote } from '../ssh.js';
import { unpacking } from './package.js';

const AT_ONCE = 4; // of each kind; sshd allows 10 sessions in a connection
const MOST = 16 << 20;
const OPENING = 15000; // for the host to open a channel
const SAYS = { 404: 'Docker does not have it any more.', 409: 'Docker cannot do that now: the container is busy or in another state.' };
const REFUSED = 'The Docker host no longer accepts the console\'s key. Remove it in Settings and add it again.';

// Whether the host can run the program. "no" is said only when nothing of it was ever there:
// then no operation can be going on either.
const ABLE = [
  'none() { [ -e /var/backups/oci-console ] && echo unknown || echo no; exit 0; }',
  'command -v python3 > /dev/null || none',
  'python3 -I -c "import importlib.util as u, sys; sys.exit(0 if u.find_spec(\'yaml\') else 3)"',
  'case $? in 0) echo yes;; 3) none;; *) echo unknown;; esac',
].join('; ');

// A channel as the network socket that node:http expects. Destroying it is immediate, even
// if the host says nothing more.
function socketOf(channel) {
  const socket = new Duplex({
    read() { channel.resume(); },
    write(chunk, _encoding, done) { channel.write(chunk, () => done()); },
    final(done) { channel.end(); done(); },
    destroy(error, done) { channel.destroy(); done(error); },
  });
  for (const name of ['setKeepAlive', 'setNoDelay', 'setTimeout', 'ref', 'unref']) socket[name] = () => socket;
  channel.stderr.resume();
  channel.on('data', (data) => { if (!socket.push(data)) channel.pause(); });
  channel.on('end', () => socket.push(null));
  channel.on('close', () => socket.destroy());
  channel.on('error', (error) => socket.destroy(error));
  return socket;
}

export function makeDockerLink({ address, port, key, fingerprint, sign = connect, idle = 30000, retry }) {
  const connection = hold({ host: address, port, key, fingerprint, refused: REFUSED }, sign);
  const commands = limit(AT_ONCE);
  const requests = limit(AT_ONCE); // the agent's own limit does not count channels still being opened

  // The program goes to the host's memory once per connection: a reboot takes it away, and
  // with it the connection.
  const sent = new WeakMap();
  function send(client) {
    if (!sent.has(client)) {
      const mine = (async () => {
        const { command, archive, run } = await unpacking();
        const { code } = await execute(client, quote(command), archive, { patience: 30000, onLate: connection.drop });
        if (code !== 0) throw new Problem(502, 'The host could not receive the program that does the updates.');
        return run;
      })();
      sent.set(client, mine);
      mine.catch(() => sent.delete(client));
    }
    return sent.get(client);
  }
  const { ask, follow, close: leave } = program(connection, async (words, client) => quote([...await send(client), ...words]), {
    retry, limit: commands, broken: 'The program on the Docker host gave an answer that could not be read.',
  });

  const able = new WeakSet();
  async function hasProgram() {
    const client = await connection.client();
    if (able.has(client)) return true;
    const { out } = await commands(() => execute(client, quote(['sh', '-c', ABLE]), '', { patience: 15000, onLate: connection.drop }));
    const said = out.trim();
    if (said === 'yes') able.add(client);
    else if (said !== 'no') throw new Problem(503, 'The host did not say if an operation is running there. Try again.');
    return said === 'yes';
  }

  // Every channel is a `docker` process on the host, so a few are kept and used again.
  const agent = new http.Agent({ keepAlive: true, maxFreeSockets: AT_ONCE });
  agent.createConnection = (_options, done) => {
    connection.client().then((client) => {
      // Exactly one of the two ends the wait: the channel, or losing it.
      let answer = done;
      const watch = (over) => {
        for (const event of ['end', 'close']) client.once(event, over);
        return () => { for (const event of ['end', 'close']) client.off(event, over); };
      };
      const finish = (error, socket) => {
        const tell = answer;
        answer = null;
        clearTimeout(late);
        unwatch();
        tell(error, socket);
      };
      const lost = () => { if (answer) finish(new Problem(503, 'The connection to the host dropped.')); };
      const unwatch = watch(lost);
      const late = setTimeout(lost, OPENING);
      client.exec(quote(['docker', 'system', 'dial-stdio']), (error, channel) => {
        if (!answer) return channel?.destroy();
        if (error) return lost();
        const socket = socketOf(channel);
        socket.once('close', watch(() => socket.destroy(new Problem(503, 'The connection to the host dropped.'))));
        finish(null, socket);
      });
    }, done);
  };
  let resting = null;
  function rest() {
    clearTimeout(resting);
    resting = setTimeout(() => agent.destroy(), idle);
    resting.unref();
  }

  const exchange = ({ method, path, body, signal }) => new Promise((resolve, reject) => {
    const headers = { Host: 'docker', ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }) };
    const request = http.request({ method, path, headers, agent, signal }, async (res) => {
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of res) {
          size += chunk.length;
          if (size > MOST) throw new Problem(502, 'Docker sent too much at once.');
          chunks.push(chunk);
        }
        resolve({ status: res.statusCode, data: Buffer.concat(chunks) });
      } catch (e) {
        reject(e);
      }
    });
    request.on('error', (e) => reject(Object.assign(e, { reused: request.reusedSocket })));
    request.end(body);
  });

  function parse(data) {
    try {
      return data.length ? JSON.parse(data) : null;
    } catch {
      throw new Problem(502, 'Docker gave an answer that could not be read.');
    }
  }

  return {
    hasProgram,
    // The path is made by the caller out of names it has checked.
    api: (method, path, { query, body, timeout = 15000, raw = false } = {}) => requests(async () => {
      const signal = AbortSignal.timeout(timeout);
      const wanted = { method, path: path + (query ? `?${new URLSearchParams(query)}` : ''), body: body === undefined ? undefined : JSON.stringify(body), signal };
      let answer;
      clearTimeout(resting);
      try {
        answer = await exchange(wanted).catch((e) => {
          // A channel that was resting may have ended meanwhile. Only reading is repeated.
          if (method === 'GET' && e.reused && !signal.aborted && !(e instanceof Problem)) return exchange(wanted);
          throw e;
        });
      } catch (e) {
        if (signal.aborted) throw new Problem(503, 'Docker took too long to answer.');
        throw e instanceof Problem ? e : new Problem(503, 'Docker does not answer on the host.');
      } finally {
        await new Promise(setImmediate); // so that the next one finds this channel free
        rest();
      }
      const { status, data } = answer;
      if (status >= 400) {
        let said = '';
        try { said = String(JSON.parse(data).message ?? '').slice(0, 300); } catch {}
        // Docker may repeat a value of a variable, so its words go apart and never to the page by themselves.
        throw Object.assign(new Problem(SAYS[status] ? status : 502, SAYS[status] ?? `Docker answered with an error (${status}).`), { said });
      }
      return raw ? data : parse(data);
    }),
    run: (args, { input = '', timeout = 30000 } = {}) => commands(async () => execute(await connection.client(), quote(args), input, { patience: timeout, onLate: connection.drop })),
    ask,
    follow,
    close() {
      leave();
      clearTimeout(resting);
      agent.destroy();
      connection.close();
    },
  };
}
