// The Debian systems that no image updates: the Docker hosts themselves and the containers with a whole
// Debian inside. What waits there is read every day, and a person decides when to install it.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Problem } from './errors.js';
import { limit } from './limit.js';
import { goodId } from './live.js';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../host/oci_console/debian.sh');
const EVERY = 12 * 3600e3; // reading the lists of packages again
const AGAIN = 3600e3; // after a failure
const BACK = 15 * 60000; // for a restart to end
const START = 3 * 60000; // for a request without an answer to begin
const KEPT = 40; // operations
const LINES = 3000; // of each one
const PACKAGE = /^Inst (\S+) (?:\[([^\]]+)\] )?\((\S+) (.*?)(?: \[[^\]]*\])?\)/;

export function readSystem(text) {
  const lines = String(text).split('\n').map((line) => line.trimEnd());
  if (lines[0] === 'other') return null;
  if (!lines.includes('end')) throw new Problem(502, 'The system gave an answer that could not be read.');
  const found = { os: null, boot: null, busy: false, broken: false, failed: null, updates: [], kept: [], restart: null };
  const restart = { kernel: null, programs: [], asked: false };
  for (const line of lines) {
    const [word, ...others] = line.split(' ');
    const rest = others.join(' ');
    if (word === 'os' || word === 'boot' || word === 'failed') found[word] = rest || null;
    else if (word === 'busy' || word === 'broken') found[word] = true;
    else if (word === 'kept') found.kept.push(rest);
    else if (word === 'kernel') restart.kernel = rest;
    else if (word === 'asked') restart.asked = true;
    else if (word === 'stale') restart.programs.push(rest);
    else if (word === 'Inst') {
      const [, name, from = null, to, origin] = PACKAGE.exec(line) ?? [];
      if (name) found.updates.push({ name, from, to, security: /security/i.test(origin) });
    }
  }
  if (restart.kernel || restart.asked || restart.programs.length) found.restart = restart;
  found.updates.sort((a, b) => b.security - a.security || a.name.localeCompare(b.name));
  return found;
}

// `docker` are the Docker hosts, `proxmox()` the Proxmox servers: [{id, name(), ask(verb, args)}].
export function makeSystems({ store, live, docker, proxmox, notify, taken = () => false, working = async () => false, changed = () => {}, now = Date.now, pause = 2000 }) {
  let { known, servers: met } = store.read('systems', { known: {}, servers: [] }); // id -> what was last seen, and the servers that were asked
  let operations = store.read('system-operations', []);
  const save = () => { store.write('systems', { known, servers: met }); };
  const keep = () => { operations = operations.filter((op, i) => !op.outcome || i >= operations.length - KEPT); store.write('system-operations', operations); };
  const time = () => new Date(now()).toISOString();
  const turns = new Map(); // one thing at a time in each system
  const turn = (id, job) => {
    if (!turns.has(id)) turns.set(id, limit(1));
    return turns.get(id)(job);
  };
  const running = (id) => operations.find((op) => op.system === id && !op.outcome) ?? null;
  const good = (id) => {
    const found = known[id];
    if (!found) throw new Problem(404, 'There is no such system.');
    return found;
  };

  // How to talk to each one. All of them say the same, because the same script answers.
  const text = fs.readFile(SCRIPT, 'utf8');
  text.catch(() => {});
  async function inside(host, words, timeout = 120000) {
    const { code, out } = await docker.link(host).run(['/bin/sh', '-c', 'said=$(cat); exec /bin/sh -c "$said" debian "$@"', 'sh', ...words], { input: await text, timeout });
    if (typeof code !== 'number') throw new Problem(503, `The connection to ${host} dropped.`);
    if (code !== 0) throw new Problem(409, `${host} could not do it.`);
    return out;
  }
  function talk(id) {
    const { host, server, vmid, uid } = good(id);
    if (host) {
      if (!docker.names().includes(host)) throw new Problem(409, 'That server is no longer here.');
      return {
        look: (fresh) => inside(host, ['look', fresh ? 'fresh' : 'again']),
        update: async (op) => {
          const said = (await inside(host, ['update', op])).trim();
          if (said !== 'started') throw new Problem(409, 'Another update is running there.');
          return {};
        },
        status: (op, from) => inside(host, ['status', op, String(from)]),
        restart: async () => {
          const said = await inside(host, ['restart']);
          if (!/^restarting$/m.test(said)) throw new Problem(409, 'Its updates are being installed.');
        },
      };
    }
    const s = proxmox().find((one) => one.id === server);
    if (!s) throw new Problem(409, 'That server is no longer here.');
    return {
      look: async (fresh) => (await s.ask('system-look', [vmid, uid, ...(fresh ? ['fresh'] : [])])).text,
      update: (op) => s.ask('system-update', [vmid, uid, op]),
      status: async (op, from) => (await s.ask('system-status', [vmid, uid, op, from])).text,
      restart: () => s.ask('system-restart', [vmid, uid]),
    };
  }

  // Which systems there are. One that was not here is checked from now on, and it is told once.
  async function find() {
    const all = docker.names().map((host) => ({ id: `docker.${host}`, host, name: host, uid: docker.list().find((h) => h.name === host)?.hostKey ?? null, running: true }));
    const silent = new Set();
    const answered = new Set();
    await Promise.all(proxmox().map(async (s) => {
      try {
        const { systems } = await s.ask('systems', []);
        answered.add(s.id);
        all.push(...systems.map(({ vmid, ...seen }) => ({ id: `lxc.${s.id}.${vmid}`, server: s.id, vmid, ...seen })));
      } catch {
        silent.add(s.id); // what it has is not known now, so nothing of it is forgotten
      }
    }));
    const next = {};
    for (const one of all) {
      const old = known[one.id];
      next[one.id] = old && old.uid === one.uid ? { ...old, ...one } : { ...one, foundAt: time(), told: [], announced: Boolean(one.host) || !met.includes(one.server) }; // a server that was just added brings its own
    }
    const here = new Set(proxmox().map((s) => s.id));
    for (const [id, one] of Object.entries(known)) if (!next[id] && (running(id) || (silent.has(one.server) && here.has(one.server)))) next[id] = one;
    known = next;
    met = [...here].filter((id) => met.includes(id) || answered.has(id));
    save();
  }

  // Security updates are told once each, and again only if telling them failed.
  async function tell(id) {
    const { uid, name, host, server, other, announced } = known[id] ?? {};
    if (!uid || other) return;
    const current = () => (known[id]?.uid === uid ? known[id] : {}); // the list may be another one after waiting for Discord
    const place = host ? '' : ` on ${proxmox().find((s) => s.id === server)?.name() ?? server}`;
    if (!announced && await notify.tell(`🆕 New Debian system found: **${name}**${place}. Its updates are checked from now on.`)) current().announced = true;
    const urgent = (current().updates ?? []).filter((u) => u.security);
    const key = (u) => `${u.name} ${u.to}`;
    const fresh = urgent.filter((u) => !current().told?.includes(key(u)));
    if (fresh.length) {
      const names = fresh.slice(0, 15).map((u) => u.name).join(', ');
      const more = fresh.length > 15 ? ` and ${fresh.length - 15} more` : '';
      if (!await notify.tell(`🔴 **${name}**${place}: ${fresh.length} new security ${fresh.length === 1 ? 'update' : 'updates'} (${names}${more}).`)) return save();
    }
    const one = current();
    if (one.told) one.told = [...new Set([...(one.partial ? one.told : []), ...urgent.map(key)])]; // those that were installed are forgotten
    save();
  }

  // `strict`: nothing is returned if it did not answer.
  async function look(id, fresh, strict = false) {
    const uid = good(id).uid;
    const one = () => { // the same system, wherever the list is by now
      const found = known[id];
      return found && found.uid === uid ? found : null;
    };
    let seen;
    try {
      seen = readSystem(await talk(id).look(fresh));
    } catch (e) {
      if (!e.status) console.error(e);
      if (one() && fresh) Object.assign(one(), { error: e.status ? e.message : 'The check failed.', triedAt: time() });
      save();
      return strict ? null : one();
    }
    if (!one()) return null;
    if (!seen) Object.assign(one(), { other: true, checkedAt: time(), triedAt: time(), error: null });
    else {
      const { failed, busy, updates, kept, ...rest } = seen;
      // While something is being installed, or was left halfway, what waits cannot be told: the last list stays.
      Object.assign(one(), rest, { other: false, partial: Boolean(busy || seen.broken || failed || (!fresh && one().partial)) }, busy || seen.broken ? {} : { updates, kept }, fresh && !busy ? { triedAt: time(), error: failed, ...(failed ? {} : { checkedAt: time() }) } : {});
    }
    save();
    await tell(id);
    return one();
  }

  const due = (one) => !one.triedAt || now() - Date.parse(one.triedAt) >= (one.error ? AGAIN : EVERY) || now() < Date.parse(one.triedAt);

  // An operation as `live` follows it: the log is read from where it was left.
  const sources = new Map();
  const shape = ({ events: _e, boot: _b, uid: _u, asked: _a, system, ...op }) => ({ ...op, vmid: null, system, resolved: true });
  function finish(op, outcome, detail) {
    if (op.outcome) return;
    Object.assign(op, { outcome, detail });
    op.events.push({ n: op.events.length + 1, t: time(), step: op.step, kind: 'end', text: `${outcome}: ${detail}` });
    keep();
  }
  const link = {
    async ask(verb, [id]) {
      const op = operations.find((o) => o.id === id);
      if (verb !== 'status' || !op) throw new Problem(404, 'There is no such operation.');
      return op;
    },
    async follow(id, from, onEvent) {
      const op = operations.find((o) => o.id === id);
      let next = from;
      const show = () => { for (; next <= op.events.length; next++) onEvent(op.events[next - 1]); };
      show();
      while (!op.outcome && !closed) {
        await (op.kind === 'system-update' ? installing(op) : restarting(op));
        show();
        if (!op.outcome) await new Promise((done) => setTimeout(done, pause));
      }
      return op.outcome ? op : null;
    },
  };
  let closed = false;
  function source(id) {
    if (!sources.has(id)) sources.set(id, { system: id, link: () => link, shape });
    return sources.get(id);
  }

  const reading = new Map(); // operation -> how far its log was read, and what is left of a line
  async function installing(op) {
    if (known[op.system]?.uid !== op.uid) return finish(op, 'failed', 'That system is no longer here.');
    const at = reading.get(op.id) ?? { from: 1, rest: '', heard: now() };
    reading.set(op.id, at);
    if (at.from === 1) op.events.length = 1; // read again from the start after the console restarted
    let state;
    let more;
    try {
      const [first, rest = ''] = (await talk(op.system).status(op.id, at.from)).split('\n');
      [state, more] = [first, Buffer.from(rest, 'base64')];
      if (!/^(running|cut|unknown|ended \d+)$/.test(state)) throw new Problem(502, 'The answer could not be read.');
    } catch (e) {
      if (!e.status) console.error(e);
      // Without a connection it goes on there, however long: it is asked again. A refusal is another thing.
      if (e.status !== 503 && now() - at.heard > BACK) finish(op, 'failed', `${op.name} does not say how the update ended: ${e.message}`);
      return;
    }
    at.heard = now();
    const lines = (at.rest + more.toString('latin1')).split('\n'); // whole characters only once a line is whole
    at.from += more.length;
    at.rest = lines.pop();
    for (const line of lines) {
      const clean = Buffer.from(line, 'latin1').toString('utf8').replace(/\x1b\[[\d;?]*[A-Za-z]/g, '').split('\r').pop().trimEnd();
      if (clean && op.events.length < LINES) op.events.push({ n: op.events.length + 1, t: time(), step: op.step, kind: 'line', text: clean });
    }
    if (state === 'running' || more.length) return;
    if (state === 'unknown' && now() - Date.parse(op.created) < START) return; // the request may still be on its way
    reading.delete(op.id);
    if (state === 'unknown') return finish(op, 'failed', 'The update did not start.');
    if (state === 'ended 0') known[op.system].partial = false; // it read all the lists
    const seen = await look(op.system, false, true);
    if (state !== 'ended 0') return finish(op, 'failed', state === 'cut' ? 'The update was interrupted. Update again to finish it.' : state === 'ended 99' ? 'Some lists of packages could not be read, so there may be more to install. The log says which.' : 'Debian could not install everything. The log says why.');
    if (seen?.broken) return finish(op, 'failed', 'The installation was left halfway. Update again to finish it.');
    if (!seen) return finish(op, 'updated', `Everything was installed, but ${op.name} did not say whether it needs a restart. Check it again.`);
    if (seen.kept?.length) return finish(op, 'updated', `Installed, except what would remove other packages: ${seen.kept.join(', ')}.${seen.restart ? ` ${op.name} was not restarted.` : ''}`);
    finish(op, 'updated', seen.restart ? `Everything was installed. ${op.name} was not restarted: restart it to use the new version.` : 'Everything was installed. No restart is needed.');
  }
  async function restarting(op) {
    if (known[op.system]?.uid !== op.uid) return finish(op, 'failed', 'That system is no longer here.');
    if (!op.asked) return finish(op, 'failed', 'The console stopped before asking for the restart. Nothing was done.');
    const before = op.boot;
    let boot = null;
    try {
      boot = readSystem(await talk(op.system).look(false))?.boot;
    } catch {} // it is off, or still starting
    if (boot && boot !== before) {
      await look(op.system, false);
      return finish(op, 'restarted', `${op.name} is back.`);
    }
    if (now() - Date.parse(op.created) > BACK) finish(op, 'failed', boot ? `${op.name} did not restart.` : `${op.name} did not come back. Look at it in Proxmox or on its screen.`);
  }

  function begin(id, kind, op) {
    const one = good(id);
    const made = { id: op, kind, system: id, uid: one.uid, name: one.name, created: time(), step: kind === 'system-update' ? 'install' : 'restart', outcome: null, detail: '', snapshot: null, events: [] };
    made.events.push({ n: 1, t: time(), step: made.step, kind: 'step', text: '' });
    operations.push(made);
    keep();
    return made;
  }
  // The same request twice gives the one that exists.
  function same(id, kind, op) {
    const old = operations.find((o) => o.id === goodId(op));
    if (old && (old.system !== id || old.kind !== kind)) throw new Problem(409, 'That operation ID was already used for something else.');
    return old;
  }
  function free(id) {
    const one = good(id);
    if (running(id)) throw new Problem(409, `An operation is running on ${one.name}. Try again when it ends.`);
    if (one.host && taken(one.host)) throw new Problem(409, `An app is being changed on ${one.host}. Try again when it ends.`);
    if (!one.running) throw new Problem(409, `${one.name} is off.`);
    return one;
  }
  async function start(id, kind, op, action) {
    const { uid } = good(id);
    return turn(id, async () => {
      if (same(id, kind, op)) return { operation: op };
      if (good(id).uid !== uid) throw new Problem(409, 'That number now belongs to another container. Look again.');
      const { host } = free(id);
      if (host && await working(host)) throw new Problem(409, `An app is being changed on ${host}. Try again when it ends.`);
      free(id); // nothing began while it was asked
      live.claim(op, source(id));
      const there = talk(id); // this one until the end, whatever takes its number meanwhile
      const made = begin(id, kind, op);
      try {
        Object.assign(made, await action(made, there));
        keep();
      } catch (e) {
        // Without an answer it may have begun, so it is followed to find out.
        if (![502, 503].includes(e.status)) {
          operations = operations.filter((o) => o !== made);
          keep();
          throw e;
        }
      }
      live.follow(op, source(id));
      changed();
      return { operation: op };
    });
  }

  const shown = (id) => {
    const { uid: _u, told: _t, announced: _a, boot: _b, updates = [], other: _o, partial: _p, ...one } = known[id];
    const op = running(id);
    return { ...one, id, waiting: updates.length, security: updates.filter((u) => u.security).length, restart: one.restart ?? null, operation: op && shape(op) };
  };
  const mine = () => Object.keys(known).filter((id) => !known[id].other).sort((a, b) => known[a].name.localeCompare(known[b].name));

  let rounds = null;
  async function round(which) {
    await find();
    const ids = Object.keys(known).filter((id) => known[id].running && !running(id));
    await Promise.all(ids.map((id) => turn(id, async () => {
      if (!known[id] || running(id)) return;
      await look(id, which(id));
    })));
    changed();
  }

  return {
    list: () => mine().map(shown),
    one: (id) => ({ ...shown((good(id), id)), updates: known[id].updates ?? [] }),
    // By itself: the lists of packages when they are due, and the rest every time, because a person may also work there.
    look: () => (rounds ??= round((id) => due(known[id])).finally(() => { rounds = null; })),
    async check(id) {
      if (id !== undefined) good(id);
      await round((one) => id === undefined || one === id);
      return this.list();
    },
    update: (id, op) => start(id, 'system-update', op, async (_made, there) => {
      const { snapshot = null } = await there.update(op);
      return { snapshot };
    }),
    async restart(id, op, confirm) {
      if (confirm !== good(id).name) throw new Problem(400, `Type the name, ${good(id).name}, to restart it.`);
      return start(id, 'system-restart', op, async (made, there) => {
        if (made.name !== confirm) throw new Problem(409, 'The name changed. Look again.');
        // Without knowing this start, the next one could not be told from it.
        const seen = await there.look(false).then(readSystem).catch(() => null);
        if (!seen?.boot) throw new Problem(409, `${made.name} does not answer. Nothing was done.`);
        Object.assign(made, { boot: seen.boot, asked: true });
        keep();
        await there.restart();
        return {};
      });
    },
    busy: (host) => operations.some((op) => !op.outcome && known[op.system]?.host === host),
    busyOn: (server) => operations.some((op) => !op.outcome && known[op.system]?.server === server),
    operations: () => operations.map(shape),
    operation(id, from = 1) {
      const op = operations.find((o) => o.id === id);
      return op ? { ...shape(op), events: op.events.filter((e) => e.n >= Number(from)) } : null;
    },
    // What was going on when the console stopped.
    resume() { for (const op of operations) if (!op.outcome) live.follow(op.id, source(op.system)); },
    close() { closed = true; },
  };
}
