// The changes that a program does on the Docker hosts. The work belongs to each host: if the
// console stops, it goes on, and on return it is found and followed again.
import { Problem } from '../errors.js';
import { within } from '../limit.js';

const PATIENCE = 6000; // how long a list waits for a host
const AGAIN = 60000; // how often an operation without anybody working on it is taken up

export function makeDockerEngine({ hosts, live, held = () => false, now = Date.now, patience = PATIENCE }) {
  const looked = new Map(); // host -> when it was asked for what a cut left halfway
  const sources = new Map();

  const shape = (host, op) => ({ ...op, kind: `docker-${op.kind}`, vmid: null, app: { host, name: op.name }, resolved: false });
  function source(host) {
    if (!sources.has(host)) sources.set(host, { host, link: () => (hosts.names().includes(host) ? hosts.link(host) : null), shape: (op) => shape(host, op), refresh: true });
    return sources.get(host);
  }
  const beginning = new Map(); // host -> requests without an answer yet
  const unfinished = (host) => live.unfinished(source(host));

  async function begin(host, verb, id, wanted) {
    const link = hosts.link(host);
    if (held(host)) throw new Problem(409, `${host} itself is being updated or restarted. Try again when it ends.`);
    live.claim(id, source(host));
    beginning.set(host, (beginning.get(host) ?? 0) + 1);
    try {
      const { operation } = await link.ask(verb, [id], wanted);
      live.follow(operation, source(host));
      return { operation };
    } catch (e) {
      if (e.status === 503) looked.delete(host); // it may have begun
      throw e;
    } finally {
      beginning.set(host, beginning.get(host) - 1);
    }
  }

  const listOf = async (host) => (await within(hosts.link(host).ask('operations'), patience, host)).operations.map((op) => shape(host, op));

  const engine = {
    update: (host, id, wanted) => begin(host, 'update', id, wanted),
    rollback: (host, id, wanted) => begin(host, 'rollback', id, wanted),
    review: (host, name, tag, digest) => hosts.link(host).ask('review', [name, tag, digest]),
    // It reads the whole save, which may have many gigabytes.
    reviewSave: (host, name, save) => hosts.link(host).ask('review-save', [name, save], undefined, 900000),
    saves: (host, name) => hosts.link(host).ask('saves', [name]),
    // A host answered. What a cut or a reboot left halfway goes on, and is followed.
    seen(host) {
      const last = looked.get(host);
      if (last !== undefined && !(unfinished(host).length && now() - last >= AGAIN)) return;
      looked.set(host, now());
      hosts.link(host).ask('recover').then(({ operations }) => {
        for (const op of operations) live.follow(op.id, source(host));
      }).catch((e) => {
        looked.delete(host);
        if (!e.status) console.error(e);
      });
    },
    lost: (host) => looked.delete(host),
    // The operation that an app is in, if there is one.
    operation: (host, name) => unfinished(host).find((op) => op.name === name || op.containers?.includes(name)) ?? null,
    busy: (host) => unfinished(host).length > 0 || beginning.get(host) > 0 || live.awaited(source(host)),
    // Asks the host too: after the console starts, it may not follow yet what runs there.
    working: async (host) => engine.busy(host) || (await hosts.link(host).hasProgram() && (await listOf(host)).some((op) => !op.outcome)),
    // {operations, errors: {host: text}}
    async operations() {
      const errors = {};
      const found = await Promise.all(hosts.names().map((host) => listOf(host).catch((e) => {
        if (!e.status) console.error(e);
        errors[host] = e.status ? e.message : 'The answer could not be understood.';
        return [];
      })));
      return { operations: found.flat(), errors };
    },
    // An operation that nobody here follows: the first host that has it answers for all. Each one
    // is asked for it by its ID, since the list only has the newest.
    find: (id, from) => Promise.any(hosts.names().map(async (host) => {
      await within(hosts.link(host).ask('status', [id]), patience, host);
      return host;
    })).catch(({ errors }) => { throw errors.find((e) => e.status === 503) ?? new Problem(404, 'There is no such operation.'); }).then((host) => engine.one(host, id, from)),
    async one(host, id, from) {
      const link = hosts.link(host);
      const [op, { events }] = await Promise.all([link.ask('status', [id]), link.ask('events', [id, from])]);
      return { ...shape(host, op), events };
    },
  };
  return engine;
}
