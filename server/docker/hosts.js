// The Docker hosts the console manages, each with a key of its own.
import dns from 'node:dns/promises';
import { Problem } from '../errors.js';
import { limit } from '../limit.js';
import { connect, hostKeyOf, newKey } from '../ssh.js';
import { makeDockerLink } from './link.js';

const NAME = /^[a-z][a-z0-9-]{0,30}$/;
const ADDRESS = /^[A-Za-z0-9]([A-Za-z0-9.:-]{0,252}[A-Za-z0-9])?$/;
const PENDING = 15 * 60000;
const KEYS = '/root/.ssh/authorized_keys';

// Changes the keys file with an awk program: $1 is the key, $2 the date and `from` this machine.
// One change at a time, and none if somebody else wrote meanwhile. The rest of the file stays as it is.
const edit = (awk, { before = '', after = '' } = {}) => [
  'set -e', 'umask 077', 'f=$(readlink -f "$HOME/.ssh/authorized_keys")', 'from=${SSH_CONNECTION%% *}',
  'exec 9<"${f%/*}"', 'flock -w 10 9', ...(before ? [before] : []),
  'old=$(mktemp "$f.oci-console-XXXXXX")', 'new=$(mktemp "$f.oci-console-XXXXXX")', 'trap \'rm -f "$old" "$new"\' EXIT',
  'cat "$f" > "$old"', 'cp -p "$f" "$new"', `awk -v k="$1" -v from="$from" '${awk}' "$old" > "$new"`,
  'cmp -s "$f" "$old"', 'mv "$new" "$f"', ...(after ? [after] : []), 'echo "from $from"',
].join('; ');
// The key's own line: from now on it is good from this machine alone.
const NARROW = edit('$0 == "restrict " k { print "restrict,from=\\"" from "\\" " k; next } { print }', {
  // Already limited: the answer of an earlier try was lost on the way.
  before: '[ -n "$from" ]; if grep -qxF "restrict,from=\\"$from\\" $1" "$f"; then echo "from $from"; exit 0; fi; grep -qxF "restrict $1" "$f" || { echo absent; exit 3; }; cp -p "$f" "$f.oci-console-$2"',
});
const WIDEN = edit('$0 == "restrict,from=\\"" from "\\" " k { print "restrict " k; next } { print }', {
  before: 'grep -qxF "restrict,from=\\"$from\\" $1" "$f"', after: 'rm -f "$f.oci-console-$2"',
});
const FORGET = edit('index($0, k) == 0');
const byHand = (publicKey) => `sudo sed -i '\\#${publicKey.split(' ')[1]}#d' ${KEYS}`;

function place({ address, port = 22 }) {
  if (typeof address !== 'string' || !ADDRESS.test(address)) throw new Problem(400, 'The address is not valid.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Problem(400, 'The SSH port is not valid.');
  return { address, port };
}

async function named(address) {
  const word = async () => (/^[\d.]+$|:/.test(address) ? (await dns.reverse(address))[0] : address);
  const found = await Promise.race([word().catch(() => ''), new Promise((done) => setTimeout(done, 2000, '').unref())]);
  const first = String(found ?? '').split('.')[0].toLowerCase();
  return NAME.test(first) ? first : '';
}

export function makeDockerHosts({ store, sign = connect, open = (where) => makeDockerLink({ ...where, sign }), now = Date.now, nameOf = named }) {
  let hosts = store.read('docker-hosts', []);
  const links = new Map();
  const apart = new Set();
  const pending = new Map(); // public key -> what probe offered
  const inTurn = limit(1); // additions and removals, so each one sees what the last one left
  const linkTo = ({ address, port, key, hostKey }) => open({ address, port, key, fingerprint: hostKey });
  const find = (name) => {
    const host = hosts.find((h) => h.name === name);
    if (!host) throw new Problem(404, 'There is no such Docker host.');
    return host;
  };
  const shown = ({ name, address, port, hostKey, from }) => ({ name, address, port, hostKey, from });
  const save = (next) => { store.write('docker-hosts', next); hosts = next; };

  async function check(link, name) {
    const [docker, compose] = await Promise.all([['docker', 'version', '--format', '{{.Server.Version}}'], ['docker', 'compose', 'version', '--short']].map((c) => link.run(c)));
    if (docker.code !== 0) throw new Problem(409, `Docker does not answer on ${name}.`);
    if (compose.code !== 0) throw new Problem(409, `Docker Compose is missing on ${name}.`);
  }

  return {
    list: () => hosts.map(shown),
    names: () => hosts.map((h) => h.name),
    // A connection of its own, for work so long that it must not hold or cut the others. Whoever asks closes it.
    apart(name) {
      const link = linkTo(find(name));
      const own = { ...link, close() { apart.delete(own); link.close(); } };
      apart.add(own);
      return own;
    },
    link(name) {
      const host = find(name);
      if (!links.has(name)) links.set(name, linkTo(host));
      return links.get(name);
    },
    async probe(body) {
      const where = place(body);
      const [hostKey, name] = await Promise.all([hostKeyOf(where.address, where.port), nameOf(where.address)]);
      const pair = newKey();
      const publicKey = pair.public.trim();
      for (const [key, { at }] of pending) if (now() - at > PENDING) pending.delete(key);
      pending.set(publicKey, { ...where, key: pair.private, at: now() });
      return {
        hostKey, name, publicKey,
        command: `sudo install -d -m 700 /root/.ssh && printf '\\n%s\\n' 'restrict ${publicKey}' | sudo tee -a ${KEYS} >/dev/null`,
      };
    },
    add: (body) => inTurn(async () => {
      const where = place(body);
      const { name, publicKey, hostKey } = body;
      if (typeof name !== 'string' || !NAME.test(name)) throw new Problem(400, 'The name must start with a letter and have only small letters, numbers and hyphens.');
      const offered = pending.get(publicKey);
      if (!offered || now() - offered.at > PENDING || offered.address !== where.address || offered.port !== where.port) throw new Problem(400, 'That key is not valid any more. Start again with the address.');
      const same = hosts.find((h) => h.name === name || h.hostKey === hostKey);
      if (same) throw new Problem(409, same.name === name ? `There is already a Docker host called ${name}.` : `That machine is already here, as ${same.name}.`);
      if (typeof hostKey !== 'string') throw new Problem(400, 'The SSH identity is missing.');
      const host = { name, ...where, hostKey, key: offered.key, publicKey };
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
      const first = linkTo(host);
      let second = null;
      try {
        await check(first, name);
        const { code, out } = await first.run(['sh', '-c', NARROW, 'sh', publicKey, stamp]);
        if (code !== 0) throw new Problem(409, /^absent/m.test(out) ? `The key works, but its line in ${KEYS} is not the one shown here. Paste the command as it is.` : `The key could not be limited to this console on ${name}.`);
        host.from = /^from (\S+)$/m.exec(out)?.[1];
        second = linkTo(host);
        try {
          await check(second, name);
          save([...hosts, host]);
        } catch (e) {
          const back = await first.run(['sh', '-c', WIDEN, 'sh', publicKey, stamp]).catch(() => null);
          const now = back?.code === 0 ? 'Nothing was changed there.' : `Its key is still there. To take it out: ${byHand(publicKey)}`;
          if (!e.status) console.error(e);
          throw new Problem(e.status === 409 ? 409 : 503, e.status === 409 ? `${e.message} ${now}` : e.status ? `${name} did not let the console in again after limiting its key. ${now}` : `${name} could not be saved. ${now}`);
        }
      } catch (e) {
        second?.close();
        throw e;
      } finally {
        first.close();
      }
      pending.delete(publicKey);
      links.set(name, second);
      return shown(host);
    }),
    // Takes its own key away from the host, or says how to do it.
    remove(name) { return inTurn(async () => {
      const host = find(name);
      let gone = false;
      try {
        gone = (await this.link(name).run(['sh', '-c', FORGET, 'sh', host.publicKey.split(' ')[1]], { timeout: 10000 })).code === 0;
      } catch {}
      links.get(name)?.close();
      links.delete(name);
      save(hosts.filter((h) => h !== host));
      return { ok: true, command: gone ? null : byHand(host.publicKey) };
    }); },
    close() {
      for (const link of [...links.values(), ...apart]) link.close();
    },
  };
}
