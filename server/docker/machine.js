// How a Docker host itself is doing. Its own files say it: nothing is installed there.
import { Problem } from '../errors.js';

// Two readings of the processor a second apart, so that no earlier one has to be kept.
export const LOOK = ['sh', '-c', [
  'export LC_ALL=C', 'grep "^cpu " /proc/stat', 'sleep 1', 'grep "^cpu " /proc/stat',
  'echo "cores $(nproc)"', 'echo "uptime $(cut -d" " -f1 /proc/uptime)"', 'echo "load $(cut -d" " -f1-3 /proc/loadavg)"',
  'grep -E "^(MemTotal|MemAvailable):" /proc/meminfo',
  '(. /etc/os-release && echo "os $PRETTY_NAME")',
  // Only its own disks, and all of them or none: a sum without one of them would look fine.
  'disks=$(timeout 10 df -lPB1 -x tmpfs -x devtmpfs -x overlay -x squashfs -x efivarfs 2>/dev/null) && echo "$disks" | sed "1d; s/^/disk /"',
].join('; ')];

const number = (text) => (/^\d+(\.\d+)?$/.test(text ?? '') ? Number(text) : null);

// The share of time that was not idle nor waiting for a disk.
function busy(before, after) {
  if (!before || !after) return null;
  const spent = after.map((n, i) => n - before[i]);
  const all = spent.slice(0, 8).reduce((sum, n) => sum + n, 0); // the guests' time is already in the user's
  return all > 0 ? Math.min(1, Math.max(0, 1 - (spent[3] + spent[4]) / all)) : null;
}

export function readMachine(text) {
  const cpu = [];
  const found = { os: null, cores: null, uptime: null, load: null };
  const memory = {};
  const disks = new Map(); // a disk mounted in several places counts once
  for (const line of String(text).split('\n')) {
    const [first, ...rest] = line.trim().split(/\s+/);
    if (first === 'cpu') cpu.push(rest.map(Number));
    else if (first === 'cores' || first === 'uptime') found[first] = number(rest[0]);
    else if (first === 'load') found.load = rest.length === 3 && rest.every((n) => number(n) !== null) ? rest.map(Number) : null;
    else if (first === 'os') found.os = rest.join(' ') || null;
    else if (first === 'MemTotal:' || first === 'MemAvailable:') memory[first] = number(rest[0]) === null ? null : Number(rest[0]) * 1024;
    else if (first === 'disk') {
      const [, source, total, used, name] = /^disk (.+?)\s+(\d+)\s+(\d+)\s+\d+\s+\S+\s+(\/.*)$/.exec(line.trim()) ?? [];
      if (source && Number(total) > 0 && !(disks.get(source)?.name.length <= name.length)) disks.set(source, { name, used: Number(used), total: Number(total) });
    }
  }
  const [total = null, free = null] = [memory['MemTotal:'], memory['MemAvailable:']];
  if (total === null) throw new Problem(502, 'The host gave an answer that could not be read.');
  return {
    ...found, uptime: found.uptime === null ? null : Math.round(found.uptime), cpu: busy(cpu[0], cpu[1]),
    memory: { used: free === null ? null : total - free, total },
    storages: [...disks.values()].sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export async function machineOf(link) {
  const { out } = await link.run(LOOK, { timeout: 20000 });
  return readMachine(out);
}
