// The program that updates, packed to travel to a Docker host. It is unpacked in memory, in a
// folder named after its contents, so two versions never mix.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const HERE = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../dockerhost');
const UNPACK = [ // one line for the shell of the other side
  'set -eu', 'umask 077', 'd=$1', 'if [ -f "$d/run.py" ]', 'then cat > /dev/null', 'exit 0', 'fi',
  'mkdir -p "${d%/*}"', 't=$(mktemp -d "${d%/*}/.new.XXXXXX")', 'trap \'rm -rf "$t"\' EXIT',
  'cat > "$t/all.tar"', 'echo "$2  $t/all.tar" | sha256sum -c --status', 'tar -xf "$t/all.tar" --no-same-owner -C "$t"', 'rm "$t/all.tar"',
  'mv -T "$t" "$d" 2> /dev/null || [ -f "$d/run.py" ]',
].join('; ');

let made = null;
export function unpacking() {
  made ??= (async () => {
    const files = ['run.py', ...(await fs.readdir(path.join(HERE, 'oci_docker'))).filter((f) => f.endsWith('.py')).sort().map((f) => `oci_docker/${f}`)];
    const hash = crypto.createHash('sha256');
    for (const file of files) hash.update(`${file}\0`).update(await fs.readFile(path.join(HERE, file))).update('\0');
    const { stdout: archive } = await promisify(execFile)('tar', ['-C', HERE, '-cf', '-', ...files], { encoding: 'buffer', maxBuffer: 8 << 20 });
    const folder = `/run/oci-console/${hash.digest('hex')}`;
    return { archive, command: ['sh', '-c', UNPACK, 'sh', folder, crypto.createHash('sha256').update(archive).digest('hex')], run: ['python3', '-I', `${folder}/run.py`] };
  })();
  made.catch(() => { made = null; });
  return made;
}
