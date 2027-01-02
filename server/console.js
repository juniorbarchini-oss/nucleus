// Puts the parts together: what each request of docs/api.md does.
import { makeConnections } from './connection.js';
import { makeDockerApps } from './docker/apps.js';
import { makeDockerEngine } from './docker/engine.js';
import { makeDockerHosts } from './docker/hosts.js';
import { dockerRoutes, lasting } from './docker/routes.js';
import { unusedRoutes } from './docker/unused.js';
import { Problem } from './errors.js';
import { HEADERS } from './guard.js';
import { searchImages } from './hub.js';
import { within } from './limit.js';
import { goodId, makeLive } from './live.js';
import { makeNotify } from './notify.js';
import { makeProxmox, proxmoxRoutes } from './proxmox.js';
import { makeSystems } from './systems.js';
import { makeUsage } from './usage.js';
import { makeVersions, newerMinor } from './versions.js';
import { makeProbe } from './docker/probe.js';
import { IMAGE, makeVersionCheck } from './version.js';
import { makeStorage, ofDocker, ofProxmox } from './storage.js';

// By hand, when the server did not answer.
const LEAVE = 'sed -i "\\#oci-console remote\\\" #d" "$(readlink -f /root/.ssh/authorized_keys)"; rm -f /etc/oci-console/token; pveum user token remove oci-console@pve console';
const BACKLOG = 4 << 20; // a page that stops reading is cut; it reconnects by itself
export function makeConsole(app, { store, auth, tick = 5000, beat = 30000, search = searchImages, docker = {}, release = {}, program = {}, system = {} }) {
  const connections = makeConnections({ store });
  const servers = new Map(); // ID -> all about that Proxmox server
  const leaving = new Set(); // servers that take no more orders
  const every = () => [...servers.values()];
  // The versions of the Docker apps are read through a Proxmox server: another one is tried if it cannot.
  const readers = () => every().sort((a, b) => b.apps.connected() - a.apps.connected());
  const none = () => { throw new Problem(503, 'No Proxmox server is connected.'); };
  const tags = {
    async read(image) {
      const list = readers();
      for (const s of list.slice(0, -1)) {
        try {
          return await s.tags.read(image);
        } catch (e) {
          if (e.status !== 503) throw e;
        }
      }
      return (list.at(-1) ?? none()).tags.read(image);
    },
    list: async (image) => (readers()[0] ?? none()).tags.list(image),
  };
  const dockerHosts = makeDockerHosts({ store, ...docker.hosts });
  const probe = makeProbe(dockerHosts);
  const dockerVersions = makeVersions({
    store, tags: tags.read, file: 'docker-versions', key: (a) => `${a.host}/${a.name}`, name: ({ host, name }) => ({ host, name }), pick: newerMinor, rebuilt: true, probe,
    review: async (a, { tag, digest }) => lasting((await dockerEngine.review(a.host, a.name, tag, digest)).problems),
  });
  const dockerApps = makeDockerApps({
    hosts: dockerHosts, versions: dockerVersions, ...docker.apps,
    operation: (host, name) => dockerEngine.operation(host, name), onSeen: (host) => dockerEngine.seen(host), onLost: (host) => dockerEngine.lost(host),
  });
  const live = makeLive({
    servers: { ids: () => [...servers.keys()].filter((id) => !leaving.has(id)), link: (id) => servers.get(id)?.link() },
    store,
    name: (id, vmid) => servers.get(id)?.apps.listed().find((a) => a.vmid === vmid)?.name ?? String(vmid),
    onEnd: (op) => {
      if (op.system) return show();
      if (op.app) dockerApps.changed(op.app.host);
      else servers.get(op.server)?.apps.changed(op.vmid);
      storage.changed(op.app ? `docker/${op.app.host}` : `proxmox/${op.server}`);
      show();
    },
  });
  const dockerEngine = makeDockerEngine({ hosts: dockerHosts, live, held: (host) => systems.busy(host), ...docker.engine });
  const notify = makeNotify({ store, ...system.notify });
  const systems = makeSystems({
    store, live, docker: dockerHosts, proxmox: () => every().filter((s) => !leaving.has(s.id)), notify, taken: (host) => dockerEngine.busy(host), working: (host) => dockerEngine.working(host), changed: () => show(), ...system,
  });
  const storage = makeStorage({
    store,
    proxmox: () => every().map((s) => ({ id: s.id, name: s.name(), place: s.connection.server().hostKey, busy: live.busy(s.id), measure: () => ofProxmox(s.link()) })),
    docker: () => dockerHosts.list().map(({ name, hostKey }) => ({ name, place: hostKey, names: dockerApps.names(name), busy: dockerEngine.busy(name), measure: () => ofDocker(dockerHosts.apart(name)) })),
  });
  const usage = makeUsage({
    docker: () => dockerApps.usage(),
    oci: () => Promise.all(every().map(async (s) => {
      const { apps, sources } = await s.apps.overview();
      return {
        name: s.name(), error: [sources.proxmox, sources.host].find((source) => source.error && !source.late)?.error ?? null,
        apps: apps.filter((a) => a.status === 'running').map((a) => ({ name: a.name, memory: a.memory.used })),
      };
    })),
  });

  const releases = makeVersionCheck({ store, ...release });
  // The container of this console, when its own host is one of the Docker hosts.
  const self = async () => (dockerHosts.names().length ? (await dockerApps.overview()).docker.find((a) => a.self) ?? null : null);
  // The program of a server is not renewed while an app changes there, nor until this version of the
  // console has proven that it stays. Each host is asked, because after a restart nothing is followed here yet.
  async function busy(id) {
    if (live.busy(id)) return true;
    const { operations, errors } = await dockerEngine.operations();
    const mine = (await self())?.host;
    return operations.some((op) => !op.outcome) || Boolean(mine && errors[mine]);
  }
  function adopt(connection) {
    if (!servers.has(connection.id)) servers.set(connection.id, makeProxmox({ connection, store, live, program, busy }));
    return servers.get(connection.id);
  }
  connections.list().forEach(adopt);
  const checkPrograms = () => Promise.all(every().map((s) => s.programs.check()));

  const anything = () => servers.size > 0 || dockerHosts.names().length > 0;
  async function overview() {
    if (!anything()) throw new Problem(503, 'No server is connected.');
    const at = new Date().toISOString();
    const [seen, { docker: containers, sources }] = await Promise.all([Promise.all(every().map(async (s) => ({ id: s.id, ...await s.apps.overview() }))), dockerApps.overview()]);
    const apps = seen.flatMap((s) => s.apps);
    live.notice(apps);
    return {
      at, servers: seen.map(({ id, server, host }) => ({ id, ...server, host })), apps, docker: containers, systems: systems.list(),
      sources: { proxmox: Object.fromEntries(seen.map((s) => [s.id, s.sources])), docker: sources }, queue: live.queue(),
    };
  }
  let showing = false;
  async function show() {
    if (showing || !live.watched() || !anything()) return;
    showing = true;
    try {
      live.publish('overview', await overview());
    } catch (e) {
      console.error(e);
    } finally {
      showing = false;
    }
  }
  let looking = false;
  async function lookAtDocker() {
    await dockerApps.overview();
    const due = dockerVersions.due(dockerApps.checkable());
    if (due.length) await dockerVersions.check(due);
  }
  const timers = [
    setInterval(show, tick),
    setInterval(async () => { // new versions, also when nobody looks
      if (looking) return; // a slow registry can take longer than the time between two rounds
      looking = true;
      await Promise.all([...every().map((s) => () => s.lookWhenDue()), lookAtDocker].map((look) => look().catch((e) => console.error(e))));
      looking = false;
    }, 10 * 60000),
    setInterval(() => { storage.look().catch((e) => console.error(e)); }, 10 * 60000), // by itself: it may take longer than a round
  ];
  timers.push(setInterval(() => {
    if (releases.due()) releases.check();
    checkPrograms().catch((e) => console.error(e)).then(() => systems.look()).catch((e) => console.error(e)); // systems also by themselves
  }, 10 * 60000));
  // The first look waits a little: right after an update, the host is still ending it.
  timers.push(setTimeout(() => {
    if (releases.due()) releases.check();
    checkPrograms().catch((e) => console.error(e)).then(() => systems.look()).catch((e) => console.error(e));
  }, 60000));
  timers.forEach((timer) => timer.unref());
  live.resume();
  systems.resume();
  dockerApps.overview().catch((e) => console.error(e)); // and what the Docker hosts were doing

  function forget(id) {
    servers.delete(id);
    live.forget(id);
    store.write(`versions-${id}`, {});
  }
  let connecting = false;
  // A new server, or one of the list to connect again, with its `id`.
  async function connect(body) {
    if (connecting) throw new Problem(409, 'Another connection is being prepared.');
    connecting = true;
    let made;
    try {
      made = await connections.connect(body);
    } finally {
      connecting = false;
    }
    adopt(connections.get(made.id)).apps.forget();
    storage.changed(`proxmox/${made.id}`);
    live.resume([made.id]);
    show();
    return made;
  }
  const { route } = app;
  route('GET', '/api/servers', 'admin', () => Promise.all(every().map(async (s) => {
    const { sources } = await s.apps.overview();
    // A slow answer is not a disconnection: the pages say that it is slow.
    return { ...s.connection.server(), connected: ![sources.proxmox, sources.host].some((source) => source.error && !source.late), only: s.apps.only() };
  })));
  route('POST', '/api/servers/probe', 'admin', ({ body }) => connections.probe(body));
  route('POST', '/api/servers', 'admin', ({ body }) => connect(body));
  // Its apps go on as they are. The console takes its key and its token out, or says how to do it.
  route('DELETE', '/api/servers/:server', 'admin', async ({ params }) => {
    const s = servers.get(params.server);
    if (!s) throw new Problem(404, 'There is no such server.');
    if (connecting) throw new Problem(409, 'Another connection is being prepared.');
    if (live.busy(s.id) || systems.busyOn(s.id)) throw new Problem(409, `An operation is running or waiting on ${s.name()}. Try again when it ends.`);
    connecting = true;
    leaving.add(s.id);
    try {
      const gone = await within(s.ask('leave'), docker.patience ?? 10000, s.name()).then(() => true, (e) => {
        if (/^(Another operation is running|An operation is not finished)/.test(e.message)) throw e;
        return false;
      });
      connections.remove(s.id);
      forget(s.id);
      show();
      return { ok: true, command: gone ? null : LEAVE };
    } finally {
      leaving.delete(s.id);
      connecting = false;
    }
  });
  proxmoxRoutes(route, (id) => {
    if (!servers.has(id)) throw new Problem(404, 'There is no such server.');
    if (leaving.has(id)) throw new Problem(409, 'That server is being removed.');
    return servers.get(id);
  });
  unusedRoutes(route, { hosts: dockerHosts, engine: dockerEngine, changed: (host) => storage.changed(`docker/${host}`), looking: (host) => storage.looking(host) });

  dockerRoutes(route, { hosts: dockerHosts, apps: dockerApps, engine: { ...dockerEngine, busy: (host) => dockerEngine.busy(host) || systems.busy(host) }, versions: dockerVersions, show, tags: tags.list, probe, own: IMAGE });
  async function version() {
    const mine = await self();
    return {
      ...releases.state(), programs: Object.fromEntries(every().map((s) => [s.id, s.programs.state()])),
      // Where it runs. `ready` says whether the button can update it; if not, it is done by hand.
      self: mine && { host: mine.host, name: mine.name, image: mine.image, tag: mine.tag, ready: mine.image === IMAGE },
    };
  }
  route('GET', '/api/version', 'viewer', version);
  // With `program: false` it only looks: the programs on the Proxmox servers are not updated on the way.
  route('POST', '/api/version/check', 'admin', async ({ body }) => {
    await Promise.all([releases.check(), body?.program === false ? null : checkPrograms()]);
    return version();
  });
  route('GET', '/api/overview', 'viewer', overview);
  route('GET', '/api/usage', 'viewer', () => usage.read());
  route('GET', '/api/storage', 'viewer', () => storage.read());
  route('POST', '/api/storage/measure', 'admin', ({ body }) => storage.start(body.server));
  route('POST', '/api/versions/check', 'admin', async ({ body }) => {
    const everything = ['server', 'vmid', 'host'].every((key) => body[key] === undefined);
    if (body.server !== undefined && !servers.has(body.server)) throw new Problem(404, 'There is no such server.');
    if (body.vmid !== undefined && body.server === undefined) throw new Problem(400, 'The server of the app is missing.');
    const ofServer = async (s) => {
      if (!everything && body.server !== s.id) return [];
      await s.apps.overview();
      const answers = await s.lookUp(s.apps.listed().filter((a) => body.vmid === undefined || a.vmid === Number(body.vmid)));
      show(); // the others may take longer
      return answers;
    };
    const ofDocker = async () => {
      if (!everything && body.host === undefined) return [];
      await dockerApps.overview();
      const answers = await dockerVersions.check(dockerApps.checkable().filter((a) => everything || (a.host === body.host && (body.name === undefined || a.name === body.name))));
      show();
      return answers;
    };
    const checked = (await Promise.all([...every().map(ofServer), ofDocker()])).flat();
    show();
    return { checked };
  });
  route('GET', '/api/images', 'admin', async ({ url }) => {
    const text = (url.searchParams.get('q') ?? '').trim();
    if (text.length < 2 || text.length > 60) throw new Problem(400, 'Type between 2 and 60 characters.');
    return { images: await search(text) };
  });
  route('POST', '/api/queue', 'admin', ({ body }) => {
    // The host would refuse it later, and that would stop the updates behind it.
    const plain = Array.isArray(body.items) && every().flatMap((s) => s.apps.listed().filter((a) => !a.image && body.items.some((i) => i?.server === s.id && Number(i.vmid) === a.vmid)))[0];
    if (plain) throw new Problem(409, `${plain.name} was added without an image, so it cannot be updated from here.`);
    const queue = live.enqueue(body.items);
    return { queue, operations: body.items.map((i) => live.standsFor(i)?.id ?? null) };
  });
  route('DELETE', '/api/queue/:id', 'admin', ({ params }) => ({ queue: live.remove(goodId(params.id)) }));
  const soon = async (s, verb, args) => within(s.ask(verb, args), docker.patience ?? 6000, servers.size > 1 ? s.name() : 'The Proxmox server');
  const ofOne = async (s, id, from) => {
    const [op, { events }] = await Promise.all([soon(s, 'status', [id]), soon(s, 'events', [id, from])]);
    return { ...op, server: s.id, events };
  };
  // All the sources together. One that does not answer does not hide the others.
  route('GET', '/api/operations', 'viewer', async () => {
    const errors = {};
    const problems = [];
    const [mine, others] = await Promise.all([
      Promise.all(every().map((s) => soon(s, 'operations').then(({ operations }) => operations.map((op) => ({ ...op, server: s.id })), (e) => {
        if (!e.status) console.error(e);
        problems.push(e);
        errors[s.id] = e.status ? e.message : 'The answer could not be understood.';
        return [];
      }))), dockerEngine.operations()]);
    if (!systems.operations().length && problems.length === servers.size && dockerHosts.names().length === Object.keys(others.errors).length) throw problems[0] ?? new Problem(503, 'No server is connected.');
    return {
      operations: [...mine.flat(), ...others.operations, ...systems.operations()].sort((a, b) => (Date.parse(b.created) || 0) - (Date.parse(a.created) || 0)),
      sources: { proxmox: errors, docker: others.errors },
    };
  });
  route('GET', '/api/operations/:id', 'viewer', async ({ params, url }) => {
    const from = url.searchParams.get('from') || '1';
    if (!/^\d{1,9}$/.test(from)) throw new Problem(400, 'The number of the event is not valid.');
    const id = goodId(params.id);
    const own = systems.operation(id, from);
    if (own) return own;
    const known = live.sourceOf(id);
    if (known?.host) return dockerEngine.one(known.host, id, from);
    if (servers.has(known?.server)) return ofOne(servers.get(known.server), id, from);
    // Nobody here follows it: all are asked at once, and the one that has it answers.
    try {
      return await Promise.any([...every().map((s) => ofOne(s, id, from)), dockerEngine.find(id, from)]);
    } catch ({ errors }) {
      throw errors.find((e) => e.status === 503) ?? errors[0]; // one that did not answer may have it
    }
  });

  // The Debian systems themselves.
  route('GET', '/api/systems', 'viewer', () => ({ systems: systems.list() }));
  route('GET', '/api/systems/:system', 'viewer', ({ params }) => systems.one(params.system));
  route('POST', '/api/systems/check', 'admin', async ({ body }) => ({ systems: await systems.check(body.system) }));
  route('POST', '/api/systems/:system/update', 'admin', ({ params, body }) => systems.update(params.system, body.id));
  route('POST', '/api/systems/:system/restart', 'admin', ({ params, body }) => systems.restart(params.system, body.id, body.confirm));
  route('GET', '/api/notifications', 'admin', () => notify.state());
  route('POST', '/api/notifications', 'admin', ({ body }) => notify.set(body));
  route('POST', '/api/notifications/test', 'admin', () => notify.test());
  route('DELETE', '/api/notifications', 'admin', () => notify.forget());

  route('GET', '/api/live', 'viewer', ({ req, res }) => {
    res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    const leave = live.subscribe((type, data) => {
      if (res.writableLength > BACKLOG) res.destroy();
      else res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    });
    const heart = setInterval(() => {
      if (auth.user(req)) res.write(': here\n\n');
      else res.end();
    }, beat);
    res.on('close', () => { leave(); clearInterval(heart); });
    show();
  });

  return {
    connections,
    connect,
    proxmox: (id) => (leaving.has(id) ? null : servers.get(id) ?? null),
    docker: () => dockerHosts.names().length,
    servers: () => every().map((s) => ({ id: s.id, name: s.name(), connected: s.apps.connected() })),
    close() {
      timers.forEach(clearInterval);
      live.close();
      systems.close();
      dockerHosts.close();
      connections.close();
    },
  };
}
