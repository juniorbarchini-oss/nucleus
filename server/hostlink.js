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
    close() {
      closed = true;
      close();
      connection.close();
      for (const own of readings) own.close();
    },
  };
}

const REFUSED = 'The server does not accept the key. Run the command there first, as root, and try again.';
// The command's own key is taken out of the file. If it cannot be, it is of no use after its time.
export const tidy = (blob) => `sh -c 'f=$(readlink -f /root/.ssh/authorized_keys); grep -vF "${blob}" "$f" > "$f.oci-console" && { chmod 600 "$f.oci-console" 2>/dev/null; mv "$f.oci-console" "$f"; }'`;

// What a person runs on the server, once: root lets that key in for a while.
export const invite = (publicKey, until) => `printf '\\n%s\\n' 'restrict,expiry-time="${until.toISOString().replace(/[-:T]/g, '').slice(0, 12)}Z" ${publicKey}' >> /root/.ssh/authorized_keys`;

// Uses that key once, to install the program and another key that can only talk to it.
export async function install({ host, port, key, publicKey, fingerprint, onStep = () => {} }) {
  onStep('Connecting to the host');
  const client = await connect({ host, port, key, fingerprint, refused: REFUSED }).catch((e) => { throw e.message === REFUSED ? new Problem(409, REFUSED) : e; });
  try {
    const pair = newKey();
    onStep('Installing the program');
    const { stdout: archive } = await promisify(execFile)('tar', ['-C', PROGRAM, '--exclude=__pycache__', '--exclude=tests', '-czf', '-', '.'], { encoding: 'buffer', maxBuffer: LIMIT });
    const script = `set -e; d=$(mktemp -d); trap "rm -rf $d" EXIT; tar -xzf - -C "$d"; bash "$d/install.sh" --token --key "${pair.public}"`;
    const { code, out } = await execute(client, `sh -c '${script}'`, archive);
    const token = /^\{"token": "([^"]+)"\}$/m.exec(out)?.[1];
    if (code !== 0 || !token) throw new Problem(502, `The host could not install the program: ${out.replace(/^\{"token".*$/m, '').trim().slice(-600) || `code ${code}`}`);
    onStep('Checking the new key');
    const link = makeHostLink({ host, port, key: pair.private, fingerprint });
    try {
      await link.ask('apps');
    } finally {
      link.close();
    }
    await execute(client, tidy(publicKey.split(' ')[1])).catch(() => {});
    onStep('Ready');
    return { key: pair.private, token };
  } finally {
    client.end();
  }
}
