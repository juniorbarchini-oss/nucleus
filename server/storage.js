// How much room the apps take on each server, and on which disk. Reading every folder may take
// minutes, so it is done now and then, kept, and shown with its date.
import { Problem } from './errors.js';

const EVERY = 6 * 3600000;
const AGAIN = 3600000; // after one that failed
const SOON = 300000; // a new container is not waited for, but where they come and go all the time it would never end
const PATIENCE = 900000;
const OLD = 'The program on the Proxmox server is older than the console. Install it again in Settings.';
const NEEDS = 'This host needs Python 3 and its YAML module (python3-yaml) to measure the disks.';

const sum = (list) => list.reduce((all, n) => all + (n ?? 0), 0);

// What the apps take, what everything else takes, and what is free. The three always add up to the total.
// Docker's own sum of its images is not exact, so it cannot go beyond what the disk says.
function split({ total, used }, parts) {
  const apps = Math.min(used, sum(parts.map((p) => p.bytes)));
  return { total, used, apps, other: used - apps, free: total - used };
}

export function shape({ disks, parts }) {
  const mine = disks.map((disk) => ({ ...disk, ...split(disk, parts.filter((p) => p.disk === disk.id)) }));
  const whole = Object.fromEntries(['total', 'used', 'apps', 'other', 'free'].map((k) => [k, sum(mine.map((d) => d[k]))]));
  // Measured, but on a disk that could not be told: it is in no sum, and nobody should think it is.
  const unplaced = sum(parts.filter((p) => !mine.some((d) => d.id === p.disk)).map((p) => p.bytes));
  return { ...whole, unplaced, disks: mine, parts };
}

// How much a person could remove from a Docker host. What an app keeps to go back is not waiting for anybody.
export function leftovers({ images, volumes }) {
  const free = images.filter((i) => !i.keeps.length);
  const loose = volumes.filter((v) => v.revision); // the others cannot be removed from here
  return { images: free.length, volumes: loose.length, bytes: sum(free.map((i) => i.own)) + sum(loose.map((v) => v.bytes)) };
}

const counts = (seen) => seen && { images: seen.images, volumes: seen.volumes, bytes: seen.bytes };

// `proxmox()` is {name, place, busy, measure()} or null; `docker()` a list of {name, place, busy, measure()}.
// `place` tells one machine from another with the same name. `names` are its containers now, when known.
export function makeStorage({ store, proxmox, docker, now = Date.now }) {
  let kept = store.read('storage', {});
  let idle = store.read('unused', {}); // apart: it is also known from who looks, and one may fail without the other
  const running = new Map(); // key -> work
  let turn = 0; // what began later has a higher one, whatever the clock says
  const told = new Map(); // key -> the turn of the look that is shown
  const touched = new Map(); // key -> the turn of the last change there
  const failed = new Map(); // key -> {at, error}

  const servers = () => {
    const pve = proxmox();
    return [...(pve ? [{ ...pve, id: 'proxmox', kind: 'proxmox' }] : []), ...docker().map((host) => ({ ...host, id: `docker/${host.name}`, kind: 'docker' }))]
      .map((server) => ({ ...server, key: `${server.id} ${server.place}` }));
  };
  const last = (server) => (kept[server.id]?.place === server.place ? kept[server.id] : null);

  // A container that was not there when the server was measured has no figures yet.
  const news = (server) => {
    const seen = last(server);
    // Without the names of that time nobody can tell, and one more measure settles it.
    return Boolean(seen && server.names?.some((n) => !seen.names?.includes(n)) && now() - seen.at >= SOON);
  };

  const loose = (server) => (idle[server.id]?.place === server.place ? idle[server.id] : null);
  // The look that began last is the one that counts, whichever ends first. One from before a change says nothing.
  function publish(server, mine, begun, found) {
    if (!servers().some((s) => s.key === server.key) || told.get(server.key) > mine || touched.get(server.key) > mine) return;
    told.set(server.key, mine);
    idle = Object.fromEntries(servers().map((s) => [s.id, s.key === server.key ? { place: s.place, begun, ...found } : loose(s)]).filter(([, value]) => value));
    try {
      store.write('unused', idle);
    } catch (e) {
      console.error(e); // it is known until the console restarts
    }
  }

  async function work(server) {
    const [began, mine] = [now(), ++turn];
    const here = () => servers().some((s) => s.key === server.key); // or it was taken out, or changed for another, meanwhile
    try {
      const { disks, parts, unused } = await server.measure();
      shape({ disks, parts }); // nothing that cannot be read is kept
      if (!here()) return;
      if (unused) publish(server, mine, began, unused);
      const stale = touched.get(server.key) > mine; // it changed meanwhile: this is shown, and measured again
      const seen = { place: server.place, began, at: now(), ...(stale && { stale }), ...(server.names && { names: server.names }), disks, parts };
      const next = Object.fromEntries(servers().map((s) => [s.id, s.key === server.key ? seen : last(s)]).filter(([, value]) => value));
      store.write('storage', next);
      kept = next;
      failed.delete(server.key);
    } catch (e) {
      if (!e.status) console.error(e);
      if (here()) failed.set(server.key, { at: now(), error: e.status ? e.message : 'The answer could not be understood or kept. The details are in the console\'s log.' });
    } finally {
      running.delete(server.key);
      for (const key of failed.keys()) if (!servers().some((s) => s.key === key)) failed.delete(key);
    }
  }
  // Never beside an operation: both would fight for the same disks.
  function measure(server) {
    if (!running.has(server.key) && !server.busy) running.set(server.key, work(server));
    return running.get(server.key);
  }
  const due = (server) => {
    const seen = last(server);
    const wrong = failed.get(server.key);
    if (wrong && now() - wrong.at < AGAIN) return false;
    // Its disks were read, but not what is unused: that is worth another try before the rest is old.
    const half = server.kind === 'docker' && seen && !(loose(server)?.begun >= (seen.began ?? Infinity));
    return !seen || seen.stale || news(server) || now() - seen.at >= (half ? (seen.began ? AGAIN : 0) : EVERY);
  };

  return {
    // What is known. A server that was never measured, or has a new container, starts now.
    read() {
      const here = servers();
      for (const server of here) if ((!last(server) || news(server)) && !failed.has(server.key)) measure(server);
      return { servers: here.map((server) => {
        const seen = last(server);
        return {
          id: server.id, kind: server.kind, name: server.name, at: seen ? new Date(seen.at).toISOString() : null,
          measuring: running.has(server.key), error: failed.get(server.key)?.error ?? null, unused: counts(loose(server)),
          ...(seen ? shape(seen) : { total: null, used: null, apps: null, other: null, free: null, unplaced: null, disks: [], parts: [] }),
        };
      }) };
    },
    // Asked by a person: it does not wait for the end.
    start(id) {
      const chosen = servers().filter((s) => id === undefined || s.id === id);
      if (!chosen.length) throw new Problem(404, 'There is no such server.');
      const begun = chosen.filter((s) => measure(s));
      if (!begun.length) throw new Problem(409, `An operation is running on ${chosen[0].name}. Try again when it ends.`);
      return { measuring: begun.map((s) => s.id) };
    },
    look: () => Promise.all(servers().filter(due).map(measure)),
    // Somebody looks at what is not used there: what to call with the answer.
    looking(name) {
      const [server, begun, mine] = [servers().find((s) => s.id === `docker/${name}`), now(), ++turn];
      return (found) => { if (server) publish(server, mine, begun, leftovers(found)); };
    },
    // Something changed there: it is measured in the next round, whatever went wrong before.
    changed(name) {
      for (const server of servers().filter((s) => s.id === (name ? `docker/${name}` : 'proxmox'))) {
        failed.delete(server.key);
        touched.set(server.key, ++turn);
        if (last(server)) last(server).stale = true;
      }
    },
  };
}

// How each kind of server is asked.
export const ofProxmox = (link) => link.storage().catch((e) => { throw /^Unknown request/.test(e.message) ? new Problem(409, OLD) : e; });
export async function ofDocker(link) {
  try {
    if (!await link.hasProgram()) throw new Problem(409, NEEDS);
    const sizes = await link.ask('sizes', [], undefined, PATIENCE);
    // The disks are worth knowing also when this cannot be told.
    const unused = await link.ask('unused', [], undefined, PATIENCE).then(leftovers).catch(() => null);
    return { ...sizes, unused };
  } finally {
    link.close();
  }
}
