// The queue of updates and the live log of every operation. The work itself happens on
// the host: if the console stops, it goes on, and on return it is found and followed again.
import { Problem } from './errors.js';

const REMEMBER = 30 * 60000; // how long an ended operation is offered to a page that arrives
const ID = /^[a-z2-7]{10}$/;
const RULES = { id: ID, vmid: /^[1-9]\d{2,8}$/, tag: /^\w[\w.-]{0,127}$/, digest: /^sha256:[0-9a-f]{64}$/ };

export function goodId(id) {
  if (typeof id !== 'string' || !ID.test(id)) throw new Problem(400, 'The ID of the operation is not valid.');
  return id;
}

// `servers` is {ids(), link(id)}, the Proxmox servers. Each one has its own turn: one that does not
// answer, or an update that goes wrong there, does not hold the others.
export function makeLive({ servers, store, name, retry = 2000, onEnd = () => {} }) {
  const pages = new Set();
  const known = new Map(); // id -> { op, events, ended, from }
  const sources = new Map(); // a Proxmox server -> how to ask it; every Docker host brings its own
  function main(server) {
    if (!sources.has(server)) sources.set(server, { server, link: () => servers.link(server), shape: (op) => ({ ...op, server }) });
    return sources.get(server);
  }
  let items = store.read('queue', []);
  const working = new Set(); // servers
  let closed = false;
  const save = () => store.write('queue', items);
  const publish = (type, data) => { for (const page of pages) page(type, data); };
  const wait = () => new Promise((done) => setTimeout(done, retry).unref());

  const gone = (from) => from.server !== undefined && !servers.ids().includes(from.server);
  // An ID belongs to the first place that uses it. The same one somewhere else would mix both.
  const owners = new Map();
  function claim(id, from) {
    if ((owners.get(id) ?? from) !== from) throw new Problem(409, 'That ID belongs to an operation of another server.');
    owners.set(id, from);
  }
  for (const item of items) owners.set(item.id, main(item.server));

  // Repeats while the host does not answer. Every request carries its ID, so repeating is safe.
  async function insist(action, from) {
    while (!closed && !gone(from)) {
      try {
        return await action(from.link() || (() => { throw new Problem(503, 'No server.'); })());
      } catch (e) {
        if (e.status !== 503) throw e;
        await wait();
      }
    }
    return null;
  }

  function track(id, from) {
    try {
      claim(id, from);
    } catch (e) {
      return Promise.reject(e);
    }
    const old = known.get(id);
    if (old) return old.ended;
    const entry = { op: null, events: [], from };
    known.set(id, entry);
    const show = (op) => { entry.op = from.shape(op); publish('operation', entry.op); };
    entry.ended = (async () => {
      const first = await insist((link) => link.ask('status', [id]), from);
      if (!first) return null;
      show(first);
      const follow = () => insist((link) => link.follow(id, entry.events.length ? entry.events.at(-1).n + 1 : 1, (event) => {
        entry.events.push(event);
        publish('log', { operation: id, event });
        if (event.step === entry.op.step) return;
        entry.op = { ...entry.op, step: event.step };
        publish('operation', entry.op);
        // Some things are known only after the first steps, such as all that the operation touches.
        if (from.refresh) from.link()?.ask('status', [id]).then((op) => { if (!entry.op.outcome && !op.outcome) show(op); }).catch(() => {});
      }), from);
      // Without an end, the link was closed: if the server was connected again, it goes on through the new one.
      let last = await follow();
      while (!last && !closed && !gone(from) && known.get(id) === entry) {
        await wait();
        last = await follow();
      }
      if (!last) return null;
      show(last);
      onEnd(entry.op);
      setTimeout(() => known.delete(id), REMEMBER).unref();
      return last;
    })();
    entry.ended.catch(() => known.delete(id));
    return entry.ended;
  }

  async function work(server) {
    if (working.has(server)) return;
    working.add(server);
    const next = () => items.find((i) => i.server === server && i.state === 'running') || items.find((i) => i.server === server && i.state === 'waiting');
    try {
      for (let item = next(); item && !closed; item = next()) {
        const current = item;
        const mine = () => items.includes(current);
        item.state = 'running';
        save();
        try {
          const started = await insist((link) => {
            if (!mine()) throw new Problem(409, 'The server changed.');
            return link.ask('update', [item.vmid, item.tag, item.digest, item.id]);
          }, main(server));
          const last = started && await track(started.operation, main(server));
          if (!last) return; // the console is closing: the item stays as running and is taken up again
          item.state = last.outcome;
        } catch (e) {
          if (!e.status) console.error(e);
          Object.assign(item, { state: 'refused', error: e.status ? e.message : 'Something went wrong. The details are in the console\'s log.' });
        }
        if (item.state !== 'updated') items.forEach((other) => { if (other.server === server && other.state === 'waiting') other.state = 'skipped'; });
        save();
      }
    } finally {
      working.delete(server);
    }
  }
  const active = (i) => ['waiting', 'running'].includes(i.state);

  return {
    queue: () => items.map(({ digest, ...item }) => item),
    enqueue(wanted) {
      const good = Array.isArray(wanted) && wanted.length > 0 && wanted.length <= 100
        && wanted.every((w) => w && Object.entries(RULES).every(([key, rule]) => rule.test(String(w[key] ?? ''))) && servers.ids().includes(w.server))
        && new Set(wanted.map((w) => w.id)).size === wanted.length;
      if (!good) throw new Problem(400, 'The list of updates is not valid.');
      for (const w of wanted) claim(w.id, main(w.server));
      if (!items.some(active)) items = []; // the last round is over
      for (const w of wanted) {
        const same = (i) => i.id === w.id || (i.server === w.server && i.vmid === Number(w.vmid) && i.digest === w.digest && active(i));
        if (!items.some(same)) items.push({ id: w.id, server: w.server, vmid: Number(w.vmid), name: name(w.server, Number(w.vmid)), tag: w.tag, digest: w.digest, state: 'waiting' });
      }
      save();
      for (const server of new Set(wanted.map((w) => w.server))) work(server);
      return this.queue();
    },
    // The one in the queue that does what was asked: its own, or the one that was already there for the same build.
    standsFor: (w) => items.find((i) => i.id === w.id) ?? items.find((i) => i.server === w.server && i.vmid === Number(w.vmid) && i.digest === w.digest && active(i)) ?? null,
    remove(id) {
      const item = items.find((i) => i.id === id);
      if (!item) throw new Problem(404, 'That update is not in the queue.');
      if (item.state !== 'waiting') throw new Problem(409, 'That update has already started.');
      items = items.filter((i) => i !== item);
      save();
      return this.queue();
    },
    // Any other change: ask for it once and follow it.
    async start(server, verb, args, input, id) {
      const link = servers.link(server);
      if (!link) throw new Problem(503, 'No Proxmox server is connected.');
      if (!servers.ids().includes(server)) throw new Problem(409, 'That server is being removed.');
      claim(goodId(id), main(server));
      const { operation } = await link.ask(verb, [...args, id], input);
      track(operation, main(server)).catch(() => {});
      return { operation };
    },
    resume(list = servers.ids()) {
      for (const server of list) {
        work(server);
        insist((link) => link.ask('operations'), main(server)).then((found) => found?.operations.filter((op) => !op.outcome).forEach((op) => track(op.id, main(server)).catch(() => {})), () => {});
      }
    },
    claim,
    // An operation of another source: {link(), shape(op)}.
    follow: (id, from) => { track(id, from).catch(() => {}); },
    unfinished: (from) => [...known.values()].filter((e) => e.from === from && e.op && !e.op.outcome).map((e) => e.op),
    // Followed, but what it is doing is not known yet.
    awaited: (from) => [...known.values()].some((e) => e.from === from && !e.op),
    sourceOf: (id) => known.get(id)?.from ?? null,
    // Operations seen in the list of apps that nobody here started.
    notice(apps) {
      for (const { operation, server } of apps) if (operation && !operation.outcome) track(operation.id, main(server)).catch(() => {});
    },
    subscribe(page) {
      pages.add(page);
      for (const [id, { op, events }] of known) {
        if (op) page('operation', op);
        for (const event of events) page('log', { operation: id, event });
      }
      return () => pages.delete(page);
    },
    watched: () => pages.size > 0,
    busy: (server) => items.some((i) => i.server === server && active(i)) || [...known.values()].some(({ op, from }) => from === main(server) && op && !op.outcome),
    // That server is no longer here.
    forget(server) {
      items = items.filter((i) => i.server !== server);
      for (const [id, { from }] of known) if (from === main(server)) known.delete(id);
      save();
    },
    publish,
    close() { closed = true; },
  };
}
