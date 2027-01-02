// The console's program on the Proxmox host, over SSH with a key that can only talk to it.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Problem } from './errors.js';
import { limit } from './limit.js';
import { connect, execute, hold, newKey, program } from './ssh.js';

export { hostKeyOf, newKey } from './ssh.js';

const PROGRAM = path.join(path.dirname(fileURLToPath(import.meta.url)), '../host');
const LIMIT = 16 << 20;
const READINGS = 4;

// The program gives up on a list of versions after 300 seconds, and says why: `tagsPatience` is longer.
export function makeHostLink({ retry, patience, tagsPatience = 330000, ...where }) {
  const connection = hold(where);
  const line = (words) => words.join(' ');
  const broken = 'The program on the host gave an answer that could not be read. Install it again in Settings.';
  const { ask, follow, close } = program(connection, line, { retry, patience, broken });
  const turn = limit(READINGS);
  const readings = new Set();
  let closed = false;
  // What may take long has its own connection: one that is late cuts nothing else.
  async function apart(wait, work) {
    if (closed) throw new Problem(503, 'The connection to the host is closed.');
    const own = hold(where);
    readings.add(own);
    try {
      return await work(program(own, line, { patience: wait, broken }).ask);
    } finally {
      readings.delete(own);
      own.close();
    }
  }
  return {
    ask,
    follow,
    tags: (image) => turn(() => apart(tagsPatience, async (one) => (await one('tags', [image])).tags)),
    storage: () => apart(patience, (one) => one('storage')),
    execute: (vmid, wanted) => apart((wanted.timeout + 30) * 1000, (one) => one('exec', [vmid], wanted)),
    close() {
      closed = true;
      close();
      connection.close();
      for (const own of readings) own.close();
    },
  };
}

export const LEFT = 'The key of the command could not be taken out of the server. It stops working by itself in a few minutes.';
const REFUSED = 'The server does not accept the key. Run the command there first, as root, and try again.';
// The command's own key is taken out of the file, unless somebody else is writing it just then: every
// other key must stay. If it cannot be, it is of no use after its time.
export const tidy = (blob) => `sh -c 'umask 077; f=$(readlink -f /root/.ssh/authorized_keys); d=$(mktemp -d); trap "rm -rf $d" EXIT; for i in 1 2 3 4 5; do cat "$f" > "$d/old" || exit 1; grep -vF "${blob}" "$d/old" > "$d/new"; [ $? -le 1 ] || exit 1; n=$(mktemp "$f.oci-console-XXXXXX") || exit 1; if cat "$d/new" > "$n" && cmp -s "$f" "$d/old"; then mv "$n" "$f" && exit 0; fi; rm -f "$n"; sleep 1; done; exit 1'`;

// What a person runs on the server, once: root lets that key in for a while.
export const invite = (publicKey, until) => `printf '\\n%s\\n' 'restrict,expiry-time="${until.toISOString().replace(/[-:T]/g, '').slice(0, 12)}Z" ${publicKey}' >> /root/.ssh/authorized_keys`;

// Uses that key once, to install the program and another key that can only talk to it. The server may
// have replaced earlier ones, so `onMade` gets the new ones at once, whatever happens later.
export async function install({ host, port, key, publicKey, fingerprint, onStep = () => {}, onIn = () => {}, onMade = () => {} }) {
  onStep('Connecting to the host');
  const client = await connect({ host, port, key, fingerprint, refused: REFUSED }).catch((e) => { throw e.message === REFUSED ? new Problem(409, REFUSED) : e; });
  onIn();
  let made = null;
  let failed = null;
  let tidied = false;
  try {
    const pair = newKey();
    onStep('Installing the program');
    const { stdout: archive } = await promisify(execFile)('tar', ['-C', PROGRAM, '--exclude=__pycache__', '--exclude=tests', '-czf', '-', '.'], { encoding: 'buffer', maxBuffer: LIMIT });
    const script = `set -e; d=$(mktemp -d); trap "rm -rf $d" EXIT; tar -xzf - -C "$d"; bash "$d/install.sh" --token --key "${pair.public}"`;
    const { code, out } = await execute(client, `sh -c '${script}'`, archive, { patience: 300000, onLate: () => client.end() });
    const token = /^\{"token": "([^"]+)"\}$/m.exec(out)?.[1];
    if (code !== 0 || !token) throw new Problem(502, `The host could not install the program: ${out.replace(/^\{"token".*$/m, '').trim().slice(-600) || `code ${code}`}`);
    onMade({ key: pair.private, token });
    onStep('Checking the new key');
    const link = makeHostLink({ host, port, key: pair.private, fingerprint });
    try {
      await link.ask('apps');
    } finally {
      link.close();
    }
    made = { key: pair.private, token };
  } catch (e) {
    failed = e;
  } finally {
    tidied = await execute(client, tidy(publicKey.split(' ')[1]), undefined, { patience: 20000, onLate: () => client.end() }).then(({ code }) => code === 0, () => false);
    client.end();
  }
  if (failed) {
    if (!tidied && failed instanceof Problem) failed.message += ` ${LEFT}`;
    throw failed;
  }
  onStep('Ready');
  return { ...made, tidied };
}
