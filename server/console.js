// Puts the parts together: what each request of docs/api.md does.
import { makeApps } from './apps.js';
import { makeConnection } from './connection.js';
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
import { makeUsage } from './usage.js';
import { makeTags } from './tags.js';
import { makeVersions, newerMinor, sorted } from './versions.js';
import { makeProbe } from './docker/probe.js';
import { IMAGE, makeProgramCheck, makeVersionCheck } from './version.js';
import { makeStorage, ofDocker, ofProxmox } from './storage.js';

const BACKLOG = 4 << 20; // a page that stops reading is cut; it reconnects by itself
const RULES = {
  vmid: [/^[1-9]\d{2,8}$/, 'number of the container'],
  digest: [/^sha256:[0-9a-f]{64}$/, 'digest'],
  tag: [/^\w[\w.-]{0,127}$/, 'version'],
  image: [/^[a-z0-9][a-z0-9.:/_-]{0,254}$/, 'image'],
  volid: [/^[A-Za-z][\w.-]*:backup\/[\w./:-]+$/, 'backup'],
};
function good(kind, value) {
  const [rule, name] = RULES[kind];
  if (!rule.test(String(value ?? ''))) throw new Problem(400, `The ${name} is not valid.`);
  return String(value);
}

// The picture without a Proxmox server.
const NOTHING = { server: null, host: null, apps: [], sources: { proxmox: { asOf: null, error: null }, host: { asOf: null, error: null } } };

export function firstFree(used, only) {
  const ranges = (only ?? '100-999999999').split(' ').map((r) => r.split('-').map(Number)).filter(([a]) => a);
  for (const [from, to = from] of ranges) for (let n = Math.max(from, 100); n <= to; n++) if (!used.has(n)) return n;
  return null;
}

export function makeConsole(app, { store, auth, tick = 5000, beat = 30000, search = searchImages, docker = {}, release = {}, program = {} }) {
  const connection = makeConnection({ store });
  const ask = (verb, args, input) => {
    const link = connection.link();
    if (!link) throw new Problem(503, 'No Proxmox server is connected.');
    return link.ask(verb, args, input);
  };
  const tags = makeTags({ link: connection.link });
  const dockerHosts = makeDockerHosts({ store, ...docker.hosts });
  const probe = makeProbe(dockerHosts);
  const dockerVersions = makeVersions({
    ask, store, tags: tags.read, file: 'docker-versions', key: (a) => `${a.host}/${a.name}`, name: ({ host, name }) => ({ host, name }), pick: newerMinor, rebuilt: true, probe,
    review: async (a, { tag, digest }) => lasting((await dockerEngine.review(a.host, a.name, tag, digest)).problems),
  });
  const dockerApps = makeDockerApps({
    hosts: dockerHosts, versions: dockerVersions, ...docker.apps,
    operation: (host, name) => dockerEngine.operation(host, name), onSeen: (host) => dockerEngine.seen(host), onLost: (host) => dockerEngine.lost(host),
  });
  const versions = makeVersions({ ask, store, tags: tags.read, place: connection.link });
  const apps = makeApps({ connection, versions });
  const live = makeLive({
    connection, store,
    name: (vmid) => apps.listed().find((a) => a.vmid === vmid)?.name ?? String(vmid),
    onEnd: (op) => {
      if (op.app) dockerApps.changed(op.app.host);
      else apps.changed(op.vmid);
      storage.changed(op.app?.host);
      show();
    },
  });
  const dockerEngine = makeDockerEngine({ hosts: dockerHosts, live, ...docker.engine });
  const storage = makeStorage({
    store,
    proxmox: () => {
      const link = connection.link();
      return link && { name: connection.name() ?? 'Proxmox', place: connection.server().hostKey, busy: live.busy(), measure: () => ofProxmox(link) };
    },
    docker: () => dockerHosts.list().map(({ name, hostKey }) => ({ name, place: hostKey, names: dockerApps.names(name), busy: dockerEngine.busy(name), measure: () => ofDocker(dockerHosts.apart(name)) })),
  });
  const usage = makeUsage({
    portainer: () => connection.portainer(),
    own: () => dockerApps.usage(),
    hostName: () => connection.name() ?? 'Proxmox',
    oci: async () => (connection.pve() ? await apps.overview() : { apps: [] }).apps.filter((a) => a.status === 'running').map((a) => ({ name: a.name, memory: a.memory.used })),
  });

  const releases = makeVersionCheck({ store, ...release });
  // The container of this console, when its own host is one of the Docker hosts.
  const self = async () => (dockerHosts.names().length ? (await dockerApps.overview()).docker.find((a) => a.self) ?? null : null);
  const programs = makeProgramCheck({
    link: connection.link, ...program,
    // Not while an app changes, nor until this version of the console has proven that it stays.
    // Each host is asked, because after a restart nothing is followed here yet.
    async busy() {
      if (live.busy()) return true;
      const { operations, errors } = await dockerEngine.operations();
      const mine = (await self())?.host;
      return operations.some((op) => !op.outcome) || Boolean(mine && errors[mine]);
    },
  });

  const anything = () => !!connection.pve() || dockerHosts.names().length > 0;
  async function overview() {
    if (!anything()) throw new Problem(503, 'No Proxmox server is connected.');
    const at = new Date().toISOString();
    const [seen, { docker: containers, sources }] = await Promise.all([connection.pve() ? apps.overview() : NOTHING, dockerApps.overview()]);
    live.notice(seen.apps);
    return { ...seen, at, docker: containers, sources: { ...seen.sources, docker: sources }, queue: live.queue() };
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
  const lookUp = (list) => versions.check(list.filter((a) => a.tag));
  let looking = false;
  async function lookAtProxmox() {
    if (!connection.link()) return;
    await apps.overview();
    const due = versions.due(apps.listed());
    if (due.length) await lookUp(due);
  }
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
      await Promise.all([lookAtProxmox, lookAtDocker].map((look) => look().catch((e) => console.error(e))));
      looking = false;
    }, 10 * 60000),
    setInterval(() => { storage.look().catch((e) => console.error(e)); }, 10 * 60000), // by itself: it may take longer than a round
  ];
  timers.push(setInterval(() => {
    if (releases.due()) releases.check();
    programs.check().catch((e) => console.error(e));
  }, 10 * 60000));
  // The first look waits a little: right after an update, the host is still ending it.
  timers.push(setTimeout(() => {
    if (releases.due()) releases.check();
    programs.check().catch((e) => console.error(e));
  }, 60000));
  timers.forEach((timer) => timer.unref());
  live.resume();
  dockerApps.overview().catch((e) => console.error(e)); // and what the Docker hosts were doing

  async function mayAct(vmid) {
    const reason = await apps.mayAct(good('vmid', vmid));
    if (reason) throw new Problem(409, reason);
  }
  async function change(verb, vmid, args, input, id) {
    goodId(id);
    const started = await live.start(verb, [good('vmid', vmid), ...args], input, id);
    apps.changed(Number(vmid));
    return started;
  }

  let connecting = false;
  const { route } = app;
  route('GET', '/api/server', 'admin', async () => {
    const server = connection.server();
    if (!server) return null;
    const { sources } = await apps.overview();
    // A slow answer is not a disconnection: the pages say that it is slow.
    return { ...server, connected: ![sources.proxmox, sources.host].some((source) => source.error && !source.late), only: apps.only() };
  });
  route('POST', '/api/server/probe', 'admin', ({ body }) => connection.probe(body));
  route('POST', '/api/server', 'admin', async ({ body }) => {
    if (connecting) throw new Problem(409, 'Another connection is being prepared.');
    const old = connection.server();
    const moving = !!old && old.hostKey !== body.hostKey;
    if (moving && live.busy()) throw new Problem(409, 'An operation is running or waiting on the current server. Try again when it ends.');
    connecting = true;
    let made;
    try {
      made = await connection.connect(body);
    } finally {
      connecting = false;
    }
    if (moving) live.forget();
    apps.forget();
    storage.changed();
    live.resume();
    return made;
  });
  unusedRoutes(route, { hosts: dockerHosts, engine: dockerEngine, changed: (host) => storage.changed(host), looking: (host) => storage.looking(host) });
  route('GET', '/api/portainer', 'admin', () => connection.portainerShown());
  route('POST', '/api/portainer/probe', 'admin', ({ body }) => connection.portainerProbe(body));
  route('POST', '/api/portainer', 'admin', ({ body }) => connection.portainerConnect(body));
  route('DELETE', '/api/portainer', 'admin', () => connection.portainerForget());

  dockerRoutes(route, { hosts: dockerHosts, apps: dockerApps, engine: dockerEngine, versions: dockerVersions, show, tags: tags.list, probe, own: IMAGE });
  async function version() {
    const mine = await self();
    return {
      ...releases.state(), program: programs.state(),
      // Where it runs. `ready` says whether the button can update it; if not, it is done by hand.
      self: mine && { host: mine.host, name: mine.name, image: mine.image, tag: mine.tag, ready: mine.image === IMAGE },
    };
  }
  route('GET', '/api/version', 'viewer', version);
  route('POST', '/api/version/check', 'admin', async () => {
    await Promise.all([releases.check(), programs.check()]);
    return version();
  });
  route('GET', '/api/overview', 'viewer', overview);
  route('GET', '/api/usage', 'viewer', () => usage.read());
  route('GET', '/api/storage', 'viewer', () => storage.read());
  route('POST', '/api/storage/measure', 'admin', ({ body }) => storage.start(body.server));
  route('GET', '/api/apps/:vmid', 'viewer', async ({ params, user }) => {
    const { health, ...seen } = await apps.one(good('vmid', params.vmid));
    return { ...seen, health: user.role === 'admin' ? health : null }; // its address may carry a key
  });
  route('GET', '/api/apps/:vmid/history', 'viewer', ({ params, url }) => apps.history(good('vmid', params.vmid), url.searchParams.get('range') || 'day'));
  route('POST', '/api/versions/check', 'admin', async ({ body }) => {
    const everything = body.vmid === undefined && body.host === undefined;
    const ofProxmox = async () => {
      if (!connection.pve() || !(everything || body.vmid !== undefined)) return [];
      await apps.overview();
      return lookUp(apps.listed().filter((a) => everything || a.vmid === Number(body.vmid)));
    };
    const ofDocker = async () => {
      if (!everything && body.host === undefined) return [];
      await dockerApps.overview();
      return dockerVersions.check(dockerApps.checkable().filter((a) => everything || (a.host === body.host && (body.name === undefined || a.name === body.name))));
    };
    const checked = (await Promise.all([ofProxmox(), ofDocker()])).flat();
    show();
    return { checked };
  });
  route('GET', '/api/apps/:vmid/tags', 'admin', async ({ params }) => {
    await apps.overview();
    const mine = apps.listed().find((a) => a.vmid === Number(good('vmid', params.vmid)));
    if (!mine) throw new Problem(404, 'There is no such app.');
    if (!mine.image) throw new Problem(409, 'This app was added without an image, so it has no versions.');
    return { tags: sorted(await tags.list(mine.image)) };
  });
  route('GET', '/api/apps/:vmid/check', 'admin', ({ params, url }) => ask('check', [good('vmid', params.vmid), good('tag', url.searchParams.get('tag'))]));
  route('POST', '/api/apps/:vmid/power', 'admin', async ({ params, body }) => {
    await mayAct(params.vmid);
    await connection.pve().power(params.vmid, body.action);
    apps.changed(Number(params.vmid));
    return { ok: true };
  });
  route('GET', '/api/apps/:vmid/backups', 'admin', ({ params }) => ask('backups', [good('vmid', params.vmid)]));
  route('GET', '/api/apps/:vmid/variables', 'admin', ({ params }) => ask('variables', [good('vmid', params.vmid)]));
  route('GET', '/api/candidates', 'admin', () => ask('candidates'));
  route('GET', '/api/candidates/:vmid', 'admin', async ({ params, url }) => {
    const [image, tag] = ['image', 'tag'].map((k) => url.searchParams.get(k));
    if (tag && !image) throw new Problem(400, 'A version needs its image.');
    const found = await ask('identify', [good('vmid', params.vmid), ...(image ? [good('image', image)] : []), ...(tag ? [good('tag', tag)] : [])]);
    return { ...found, tags: sorted(found.tags) };
  });
  route('GET', '/api/candidates/:vmid/compare', 'admin', ({ params, url }) => ask('compare', [
    good('vmid', params.vmid), good('image', url.searchParams.get('image')), good('digest', url.searchParams.get('digest'))]));
  route('GET', '/api/candidates/:vmid/version', 'admin', ({ params, url }) => ask('find', [good('vmid', params.vmid), good('image', url.searchParams.get('image'))]));
  route('GET', '/api/images', 'admin', async ({ url }) => {
    const text = (url.searchParams.get('q') ?? '').trim();
    if (text.length < 2 || text.length > 60) throw new Problem(400, 'Type between 2 and 60 characters.');
    return { images: await search(text) };
  });
  route('GET', '/api/image', 'admin', ({ url }) => ask('inspect', [good('image', url.searchParams.get('image')), good('tag', url.searchParams.get('tag'))]));
  route('GET', '/api/options', 'admin', async () => {
    await overview();
    const pve = connection.pve();
    const [storages, bridges, guests] = await Promise.all([
      pve.get('/nodes/localhost/storage'), pve.get('/nodes/localhost/network', { type: 'any_bridge' }), pve.get('/cluster/resources', { type: 'vm' })]);
    const main = bridges.find((b) => b.gateway) || {};
    return {
      storages: storages.filter((s) => s.active).map((s) => {
        const content = String(s.content).split(',');
        return { name: s.storage, type: s.type, free: s.avail, apps: content.includes('rootdir'), backups: content.includes('backup') };
      }).filter((s) => s.apps || s.backups),
      bridges: bridges.map((b) => b.iface).sort(),
      nextVmid: firstFree(new Set(guests.map((g) => Number(g.vmid))), apps.only()),
      gateway: main.gateway ?? null, prefix: main.cidr ? Number(main.cidr.split('/')[1]) : null,
    };
  });

  route('POST', '/api/queue', 'admin', ({ body }) => {
    // The host would refuse it later, and that would stop the updates behind it.
    const plain = Array.isArray(body.items) && apps.listed().find((a) => !a.image && body.items.some((i) => Number(i?.vmid) === a.vmid));
    if (plain) throw new Problem(409, `${plain.name} was added without an image, so it cannot be updated from here.`);
    return { queue: live.enqueue(body.items) };
  });
  route('DELETE', '/api/queue/:id', 'admin', ({ params }) => ({ queue: live.remove(goodId(params.id)) }));
  route('POST', '/api/apps/:vmid/rollback', 'admin', async ({ params, body }) => {
    const mine = (await ask('apps')).apps.find((a) => a.vmid === Number(params.vmid));
    if (!mine) throw new Problem(404, 'There is no such app.');
    if (body.confirm !== mine.name) throw new Problem(400, `Type the name of the app, ${mine.name}, to go back.`);
    return change('rollback', params.vmid, [good('volid', body.volid)], undefined, body.id);
  });
  route('POST', '/api/apps/:vmid/delete', 'admin', async ({ params, body }) => {
    const mine = (await ask('apps')).apps.find((a) => a.vmid === Number(params.vmid));
    if (!mine) throw new Problem(404, 'There is no such app.');
    if (body.confirm !== mine.name) throw new Problem(400, `Type the name of the app, ${mine.name}, to delete it.`);
    if ((body.uid ?? null) !== (mine.uid ?? null)) throw new Problem(409, 'This number now belongs to another app. Load the page again.');
    if (mine.running !== false) throw new Problem(409, `Turn ${mine.name} off before deleting it.`);
    return change('delete', params.vmid, [], { name: body.confirm, uid: mine.uid ?? null }, body.id);
  });
  route('POST', '/api/apps/:vmid/variables', 'admin', ({ params, body: { id, ...wanted } }) => change('set-variables', params.vmid, [], wanted, id));
  route('POST', '/api/apps', 'admin', ({ body: { id, vmid, ...wanted } }) => change('create', vmid, [], wanted, id));
  route('POST', '/api/apps/:vmid/enroll', 'admin', async ({ params, body }) => {
    await ask('enroll', [good('vmid', params.vmid)], body);
    versions.forget(Number(params.vmid)); // it may be another image, or time may have passed without one
    apps.changed(Number(params.vmid));
    return apps.one(params.vmid);
  });
  route('DELETE', '/api/apps/:vmid/enroll', 'admin', async ({ params }) => {
    await ask('unlist', [good('vmid', params.vmid)]);
    versions.forget(Number(params.vmid));
    apps.changed(Number(params.vmid));
    return { ok: true };
  });

  const soon = async (verb, args) => within(ask(verb, args), docker.patience ?? 6000, 'The Proxmox server');
  // Both sources together. One that does not answer does not hide the other.
  route('GET', '/api/operations', 'viewer', async () => {
    const [mine, others] = await Promise.all([soon('operations').catch((e) => e), dockerEngine.operations()]);
    const failed = mine instanceof Error ? mine : null;
    if (failed && dockerHosts.names().length === Object.keys(others.errors).length) throw failed;
    if (failed && !failed.status) console.error(failed);
    return {
      operations: [...(failed ? [] : mine.operations), ...others.operations].sort((a, b) => (Date.parse(b.created) || 0) - (Date.parse(a.created) || 0)),
      sources: { host: failed && connection.link() ? (failed.status ? failed.message : 'The answer could not be understood.') : null, docker: others.errors },
    };
  });
  route('GET', '/api/operations/:id', 'viewer', async ({ params, url }) => {
    const from = url.searchParams.get('from') || '1';
    if (!/^\d{1,9}$/.test(from)) throw new Problem(400, 'The number of the event is not valid.');
    const id = goodId(params.id);
    const known = live.sourceOf(id)?.host;
    if (known) return dockerEngine.one(known, id, from);
    // Nobody here follows it: all are asked at once, and the one that has it answers.
    const mine = Promise.all([soon('status', [id]), soon('events', [id, from])]).then(([op, { events }]) => ({ ...op, events }));
    try {
      return await Promise.any([mine, dockerEngine.find(id, from)]);
    } catch ({ errors }) {
      throw errors.find((e) => e.status === 503) ?? errors[0]; // one that did not answer may have it
    }
  });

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
    connection,
    apps,
    mayOpen: (vmid) => apps.mayOpen(vmid),
    mayStay: apps.mayStay,
    docker: () => dockerHosts.names().length,
    server: () => connection.server() && { name: connection.name(), connected: apps.connected() },
    close() {
      timers.forEach(clearInterval);
      live.close();
      dockerHosts.close();
      connection.close();
    },
  };
}
