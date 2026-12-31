// One picture of the apps, made from what Proxmox measures and what the host program knows.
import { Problem } from './errors.js';
import { holds } from './limit.js';

const FRESH = 4000; // how old a reading may be when someone asks
const SLOW = 60000; // addresses and disk space
const BACKUPS = 10 * 60000;
const PATIENCE = 5000; // how long the page waits for a source
const SPARK = 5 * 60000;
const POINTS = 48;
const RANGES = ['hour', 'day', 'week', 'month'];
const TEMPORARY = /^oci-console [a-z2-7]{10}/; // containers the host program makes and removes

const number = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const tags = (text) => String(text || '').split(/[;, ]+/);

function network(net0) {
  const part = Object.fromEntries(String(net0 || '').split(',').map((p) => p.split(/=(.*)/s).slice(0, 2)));
  const address = /^(\d+(?:\.\d+){3})\/\d+$/.exec(part.ip || '');
  return { ip: address ? address[1] : null, mac: part.hwaddr || null, bridge: part.bridge || null, gateway: part.gw || null };
}

function address(health) {
  try {
    return health?.type === 'http' ? `${new URL(health.url).origin}/` : null;
  } catch {
    return null;
  }
}

// Averages of equal parts of the day; a part without figures stays unknown.
function spark(points) {
  const out = [];
  const size = Math.max(1, points.length / POINTS);
  for (let i = 0; i < Math.min(POINTS, points.length); i++) {
    const known = points.slice(Math.floor(i * size), Math.floor((i + 1) * size)).map((p) => number(p.cpu)).filter((v) => v !== null);
    out.push(known.length ? known.reduce((a, b) => a + b, 0) / known.length : null);
  }
  return out;
}

// Gives up waiting, not the reading: what it brings is kept for the next one who asks.
const within = (promise, ms, late) => {
  let timer;
  const over = new Promise((done, fail) => { timer = setTimeout(() => (late ? fail(new Problem(503, late)) : done(undefined)), ms); });
  promise.catch(() => {});
  return Promise.race([promise, over]).finally(() => clearTimeout(timer));
};

export function makeApps({ connection, versions, id = null, now = Date.now, patience = PATIENCE }) {
  // The last good answer of each thing, and when it came.
  const kept = new Map();
  let turn = 0; // what was asked of the server before is of no use after changing it
  const still = (mine) => { if (mine !== turn) throw new Problem(503, 'The server was changed.'); };
  async function keep(key, age, read) {
    const old = kept.get(key);
    if (old?.reading) return old.reading;
    if (old && 'value' in old && !old.stale && now() - old.at < age) return old.value;
    const mine = turn;
    // What changed while it was being read makes it old from the start.
    const store = (entry) => { if (mine === turn) kept.set(key, { ...entry, stale: Boolean(entry.stale || kept.get(key)?.stale) }); };
    const reading = read().then((value) => { store({ value, at: now() }); return value; }, (e) => { store({ ...old, reading: null }); throw e; });
    kept.set(key, { ...old, stale: false, reading });
    return reading;
  }
  const last = (key) => kept.get(key)?.value;
  const later = (promise) => within(promise.catch(() => undefined), patience / 2); // figures the page can do without

  const LATE = { pve: 'Proxmox is taking too long to answer.', host: 'The host program is taking too long to answer.' };
  const trouble = {};
  const late = (key, error = trouble[key]) => error === LATE[key] && holds(kept.get(key)?.at, now());
  const speeds = new Map(); // vmid -> last counters
  function speed(row) {
    const before = speeds.get(row.vmid);
    const current = { at: now(), in: number(row.netin), out: number(row.netout) };
    speeds.set(row.vmid, current);
    const seconds = before && (current.at - before.at) / 1000;
    if (!seconds || row.status !== 'running' || current.in < before.in || current.out < before.out) return null;
    return { in: (current.in - before.in) / seconds, out: (current.out - before.out) / seconds };
  }

  const server = () => {
    const pve = connection.pve();
    if (!pve) throw new Problem(503, 'No Proxmox server is connected.');
    return pve;
  };
  const program = async (verb, args) => {
    const link = connection.link();
    if (!link) throw new Problem(503, 'No Proxmox server is connected.');
    return link.ask(verb, args);
  };

  // Both check after every wait: what they keep or ask for next belongs to the server they began with.
  const readPve = () => keep('pve', FRESH, async () => {
    const mine = turn;
    const pve = server();
    // Proxmox takes more than 10 s over the storages when one of them is off, as after a power cut.
    const storages = later(keep('storages', SLOW, () => pve.get('/nodes/localhost/storage'))).then((found) => found ?? last('storages') ?? []);
    const [status, list, version] = await Promise.all([
      pve.get('/nodes/localhost/status'), pve.get('/nodes/localhost/lxc'), keep('version', SLOW, () => pve.get('/version'))]);
    still(mine);
    const containers = [];
    for (const found of list.filter((c) => tags(c.tags).includes('oci'))) {
      const row = { ...found, vmid: Number(found.vmid) };
      const config = await later(keep(`config ${row.vmid}`, SLOW, async () => {
        const c = await pve.get(`/nodes/localhost/lxc/${row.vmid}/config`); // it holds variable values: only this part is kept
        return { ...network(c.net0), temporary: TEMPORARY.test(c.description || '') };
      })) ?? last(`config ${row.vmid}`) ?? { ...network(''), temporary: false };
      still(mine);
      if (config.temporary) continue;
      const day = await later(keep(`spark ${row.vmid}`, SPARK, async () => spark(await pve.get(`/nodes/localhost/lxc/${row.vmid}/rrddata`, { timeframe: 'day', cf: 'AVERAGE' }))));
      still(mine);
      containers.push({ ...row, ...config, spark: day ?? last(`spark ${row.vmid}`) ?? [], net: speed(row) });
    }
    return {
      server: { version: version.version, uptime: number(status.uptime) },
      host: {
        cpu: number(status.cpu), cores: number(status.cpuinfo?.cpus), load: (status.loadavg || []).map(Number),
        memory: { used: number(status.memory?.used), total: number(status.memory?.total) },
        storages: (await storages).filter((s) => s.active).map((s) => ({ name: s.storage, type: s.type, used: number(s.used), total: number(s.total) })),
      },
      containers: containers.sort((a, b) => a.vmid - b.vmid),
    };
  });

  const readHost = () => keep('host', FRESH, async () => {
    const mine = turn;
    const { apps, only = null } = await program('apps');
    still(mine);
    const [disks, latest, candidates] = await Promise.all([
      later(keep('disks', SLOW, async () => (await program('disks')).disks)),
      later(keep('latest', BACKUPS, async () => (await program('latest')).latest)),
      later(keep('candidates', SLOW, async () => (await program('candidates')).candidates))]);
    return { apps, only, disks: disks ?? last('disks') ?? {}, latest: latest ?? last('latest') ?? {}, candidates: candidates ?? last('candidates') ?? [] };
  });

  // A source already in trouble is given a moment only, until a reading of it comes, even if late.
  async function source(key, read) {
    let error = null;
    const mine = turn;
    try {
      const reading = read().then(() => { if (mine === turn) trouble[key] = null; });
      await (trouble[key] ? within(reading, patience / 5, trouble[key]) : within(reading, patience, LATE[key]));
    } catch (e) {
      if (!e.status) console.error(e);
      error = e.status ? e.message : 'The answer could not be understood.';
    }
    if (mine === turn) trouble[key] = error;
    const at = kept.get(key)?.at;
    return { asOf: at ? new Date(at).toISOString() : null, error, late: late(key, error) };
  }

  function join(row, host) {
    const mine = host?.apps.find((a) => a.vmid === row.vmid);
    const candidate = host?.candidates.find((c) => c.vmid === row.vmid);
    const version = mine ? versions.get(row.vmid, mine) : { update: null, checkedAt: null, checkError: null };
    return {
      kind: 'oci', server: id, vmid: row.vmid, uid: mine?.uid ?? null, name: mine?.name || row.name, status: row.status, listed: !!mine, allowed: !!mine || !!candidate?.allowed,
      ip: row.ip, url: address(mine?.health), image: mine?.image ?? null, tag: mine?.tag ?? null, digest: mine?.digest ?? null,
      memory: { used: number(row.mem), total: number(row.maxmem) }, cpu: number(row.cpu), cores: number(row.cpus), net: row.net, uptime: number(row.uptime),
      spark: row.spark, disks: mine ? host.disks[row.vmid] ?? null : null, ...version,
      lastBackup: host?.latest[row.vmid] ?? null, operation: mine?.operation ?? null,
    };
  }

  async function overview() {
    const mine = turn;
    const [proxmox, host] = await Promise.all([source('pve', readPve), source('host', readHost)]);
    if (mine !== turn) return overview(); // the server was changed meanwhile: how the one before was says nothing of this one
    const pve = last('pve');
    return {
      server: { name: connection.name(), version: pve?.server.version ?? null, uptime: pve?.server.uptime ?? null },
      host: pve?.host ?? null,
      apps: (pve?.containers ?? []).map((row) => join(row, last('host'))),
      sources: { proxmox, host },
    };
  }

  async function container(vmid) {
    await source('pve', readPve);
    const row = last('pve')?.containers.find((c) => c.vmid === Number(vmid));
    if (!row) throw trouble.pve ? new Problem(503, trouble.pve) : new Problem(404, 'There is no such app.');
    return row;
  }

  return {
    overview,
    listed: () => last('host')?.apps ?? [],
    only: () => last('host')?.only ?? null,
    // As of the last reading. A slow answer is not a disconnection.
    connected: () => ['pve', 'host'].every((key) => trouble[key] === null || late(key)),
    forget: () => { turn += 1; kept.clear(); speeds.clear(); for (const key of Object.keys(trouble)) delete trouble[key]; }, // another server
    async one(vmid) {
      const row = await container(vmid);
      await source('host', readHost);
      const mine = last('host')?.apps.find((a) => a.vmid === row.vmid);
      return { ...join(row, last('host')), mac: row.mac, bridge: row.bridge, gateway: row.gateway, health: mine?.health ?? null, backup_storage: mine?.backup_storage ?? null, ephemeral: mine?.ephemeral ?? [] };
    },
    async history(vmid, range) {
      if (!RANGES.includes(range)) throw new Problem(400, 'The range must be hour, day, week or month.');
      const row = await container(vmid);
      const points = await server().get(`/nodes/localhost/lxc/${row.vmid}/rrddata`, { timeframe: range, cf: 'AVERAGE' });
      return { range, points: points.map((p) => ({ t: new Date(p.time * 1000).toISOString(), cpu: number(p.cpu), memory: number(p.mem), netIn: number(p.netin), netOut: number(p.netout), disk: number(p.disk) })) };
    },
    // null when power and console are fine, or the reason why not. Always asks the host.
    async mayAct(vmid) {
      try {
        const app = (await program('apps')).apps.find((a) => a.vmid === Number(vmid));
        if (!app) return 'This container is not managed by Nucleus.';
        return app.operation ? 'This app has an operation that did not finish.' : null;
      } catch (e) {
        if (!e.status) throw e;
        return e.message;
      }
    },
    // The same for a terminal. The host also checks that the image has a shell, and points the console at it.
    async mayOpen(vmid) {
      const why = await this.mayAct(vmid);
      if (why) return why;
      try {
        await program('terminal', [String(vmid)]);
        return null;
      } catch (e) {
        if (!e.status) throw e;
        return e.message;
      }
    },
    // An open console ends when its app stops being managed. As of the last reading.
    mayStay: (vmid) => !last('host') || last('host').apps.some((a) => a.vmid === vmid),
    // After a change, the next picture is read again.
    changed(vmid) {
      for (const [key, value] of kept) if (['pve', 'host', 'disks', 'latest', 'candidates', `config ${vmid}`].includes(key)) value.stale = true;
    },
  };
}
