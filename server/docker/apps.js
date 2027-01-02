// One picture of the containers of every Docker host. Each host is read on its own clock,
// so one that does not answer neither delays nor hides the others.
import os from 'node:os';
import { Problem } from '../errors.js';
import { holds } from '../limit.js';
import { memoryOf } from '../usage.js';
import { machineOf } from './machine.js';

const FRESH = 4000; // how old a reading may be when someone asks
const FIGURES = 30000; // memory and CPU
const PATIENCE = 5000; // how long a page waits for a host
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const COMPOSE = 'com.docker.compose.';
const ACTIONS = { start: 'start', stop: 'stop', restart: 'restart' };
const LINES = 2000;
const HEALTH = ['healthy', 'unhealthy', 'starting'];

export function goodName(name) {
  if (typeof name !== 'string' || !NAME.test(name)) throw new Problem(400, 'The name of the container is not valid.');
  return name;
}

// redis -> docker.io/library/redis, latest. An image named only by its ID has no name.
export function fullImage(ref) {
  const [name, digest = null] = String(ref ?? '').split('@');
  if (!name || /^sha256:|^[0-9a-f]{64}$/.test(name)) return { image: null, tag: null, digest: null };
  const colon = name.lastIndexOf(':');
  const tagged = colon > name.lastIndexOf('/');
  const short = tagged ? name.slice(0, colon) : name;
  const [first, ...rest] = short.split('/');
  const registry = rest.length > 0 && (/[.:]/.test(first) || first === 'localhost');
  const image = (registry ? short : `docker.io/${short}`).replace(/^(index\.)?docker\.io\/(?!.*\/)/, 'docker.io/library/').replace(/^index\./, '');
  return { image, tag: tagged ? name.slice(colon + 1) : digest ? null : 'latest', digest };
}

const number = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const words = (e) => (e instanceof Problem ? e.message : 'The answer could not be understood.');
const tooLong = (host) => `${host} is taking too long to answer.`;
const nameOf = (c) => (c.Names ?? []).map((n) => n.replace(/^\//, '')).find((n) => !n.includes('/')) ?? String(c.Id).slice(0, 12);
const health = (text) => /\((?:health: )?(healthy|unhealthy|starting)\)/.exec(text ?? '')?.[1] ?? null;
const status = (state) => ({ running: 'running', restarting: 'restarting', paused: 'paused' })[state] ?? 'stopped';

function ports(found) {
  const seen = new Map();
  for (const { PublicPort, PrivatePort, Type } of found ?? []) if (PublicPort && Type === 'tcp') seen.set(PublicPort, { public: PublicPort, private: PrivatePort });
  return [...seen.values()].sort((a, b) => a.public - b.public);
}

// The share of the machine used between two readings.
function cpu(before, stats) {
  const used = stats.cpu_stats?.cpu_usage?.total_usage - before?.cpu_stats?.cpu_usage?.total_usage;
  const all = stats.cpu_stats?.system_cpu_usage - before?.cpu_stats?.system_cpu_usage;
  return all > 0 && used >= 0 ? used / all : null;
}

// Docker sends the output in frames of [stream, 0, 0, 0, length], unless there is a terminal.
export function readLogs(data, tty) {
  const lines = [];
  const rest = { stdout: [], stderr: [] };
  const line = (stream, bytes) => {
    // eslint-disable-next-line no-control-regex
    const text = Buffer.concat(bytes).toString('utf8').replace(/\r$/, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    const [, t = null, said] = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) ?(.*)$/s.exec(text) ?? [null, null, text];
    lines.push({ t, stream, text: said });
  };
  const take = (stream, part) => {
    let from = 0;
    for (let end = part.indexOf(10); end >= 0; end = part.indexOf(10, from)) {
      line(stream, [...rest[stream], part.subarray(from, end)]);
      rest[stream] = [];
      from = end + 1;
    }
    if (from < part.length) rest[stream].push(part.subarray(from));
  };
  if (tty) take('stdout', data);
  else {
    for (let at = 0; at + 8 <= data.length;) {
      const size = data.readUInt32BE(at + 4);
      take(data[at] === 2 ? 'stderr' : 'stdout', data.subarray(at + 8, at + 8 + size));
      at += 8 + size;
    }
  }
  for (const stream of ['stdout', 'stderr']) if (rest[stream].length) line(stream, rest[stream]);
  return lines;
}

// The same names as host/oci_console/inside.py. Longest first: one may be part of another.
const SECRET = /PASS|SECRET|TOKEN|KEY|CREDENTIAL|AUTH|DSN|DATABASE|_URL|_URI/i;
export const secretsOf = (env) => (env ?? []).map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)])
  .filter(([name]) => SECRET.test(name)).flatMap(([, value]) => value.split(/\r?\n/)) // a log comes line by line
  .filter((value) => value.length >= 4).sort((a, b) => b.length - a.length);

const UNKNOWN = { get: () => ({ update: null, checkedAt: null, checkError: null }) };

export function makeDockerApps({ hosts, versions = UNKNOWN, now = Date.now, patience = PATIENCE, me = os.hostname(), operation = () => null, onSeen = () => {}, onLost = () => {} }) {
  const kept = new Map(); // host -> what is known of it
  const of = (host) => {
    if (!kept.has(host)) kept.set(host, { list: null, at: null, stale: false, error: null, reading: null, figures: new Map(), measured: null, measuring: false, machine: null, looking: false, digests: new Map(), built: new Set() });
    return kept.get(host);
  };
  const isMe = (id) => /^[0-9a-f]{12}$/.test(me) && String(id).startsWith(me);

  async function digests(link, state, list) {
    for (const { ImageID } of list) {
      if (state.digests.has(ImageID)) continue;
      const image = await link.api('GET', `/images/${encodeURIComponent(ImageID)}/json`).catch((e) => { if (e.status === 503) throw e; return {}; });
      state.digests.set(ImageID, (image.RepoDigests ?? []).map(String));
      // Docker says where an image came from. What was built here is in no registry, though it may have a digest.
      if (image.Identity?.Build?.length && !image.Identity.Pull?.length) state.built.add(ImageID);
    }
  }

  async function measure(link, state) {
    if (state.measuring || (state.measured && now() - state.measured < FIGURES)) return;
    state.measuring = true;
    try {
      const running = state.list.filter((c) => c.State === 'running');
      const next = new Map();
      await Promise.all(running.map(async (c) => {
        const stats = await link.api('GET', `/containers/${c.Id}/stats`, { query: { stream: false, 'one-shot': true } }).catch(() => null);
        if (stats) next.set(c.Id, { stats: { cpu_stats: stats.cpu_stats }, cpu: cpu(state.figures.get(c.Id)?.stats, stats), used: memoryOf(stats), total: number(stats.memory_stats?.limit) });
      }));
      Object.assign(state, { figures: next, measured: now() });
    } finally {
      state.measuring = false;
    }
  }

  // The host itself, on the same clock as the figures. What is not known is not guessed.
  async function lookAtMachine(link, state) {
    if (state.looking || (state.machine && now() - state.machine.at < FIGURES)) return;
    state.looking = true;
    try {
      state.machine = { at: now(), seen: await machineOf(link).catch((e) => { if (!e.status) console.error(e); return null; }) };
    } finally {
      state.looking = false;
    }
  }

  function read(host) {
    const state = of(host);
    state.reading ??= (async () => {
      state.stale = false;
      const at = now(); // when it was asked: what it says is at least this recent
      try {
        const link = hosts.link(host);
        const list = await link.api('GET', '/containers/json', { query: { all: true } });
        if (!Array.isArray(list)) throw new Problem(502, 'Docker gave an answer that could not be read.');
        await digests(link, state, list);
        Object.assign(state, { list, at, error: null });
        onSeen(host);
        measure(link, state).catch((e) => console.error(e));
        lookAtMachine(link, state).catch((e) => console.error(e));
      } catch (e) {
        if (!e.status) console.error(e);
        state.error = words(e);
        onLost(host);
      } finally {
        state.reading = null;
      }
    })();
    return state.reading;
  }

  // The last picture, renewed if it is old. A host already known to be in trouble is not waited for.
  async function look(host) {
    const state = of(host);
    if (state.at !== null && !state.stale && !state.error && now() - state.at < FRESH) return state;
    // A reading that began before a change may still show how things were.
    const reading = state.stale && state.reading ? state.reading.then(() => read(host)) : read(host);
    if (state.error) return state;
    let timer;
    const late = new Promise((done) => { timer = setTimeout(done, patience, true); });
    if (await Promise.race([reading.then(() => false), late])) state.error = tooLong(host);
    clearTimeout(timer);
    return state;
  }

  // One image may be known by several digests of the same repository.
  const digestsOf = (state, c, image) => (state.digests.get(c.ImageID) ?? []).filter((d) => image && fullImage(d).image === image).map((d) => d.split('@')[1]);

  function shape(host, state, c) {
    const { image, tag, digest } = fullImage(c.Image);
    const installed = { image, tag, digest: digest ?? digestsOf(state, c, image)[0] ?? null };
    const figures = state.figures.get(c.Id);
    const name = nameOf(c);
    const built = state.built.has(c.ImageID);
    return {
      kind: 'docker', host, name, project: c.Labels?.[`${COMPOSE}project`] ?? null, service: c.Labels?.[`${COMPOSE}service`] ?? null,
      status: status(c.State), health: health(c.Status), ...installed, ports: ports(c.Ports),
      memory: { used: figures?.used ?? null, total: figures?.total ?? null }, cpu: figures?.cpu ?? null, uptime: null, self: isMe(c.Id), built,
      ...(built ? UNKNOWN : versions).get(`${host}/${name}`, installed), operation: operation(host, name),
    };
  }

  async function container(host, name) {
    const link = hosts.link(host);
    try {
      return { link, found: await link.api('GET', `/containers/${encodeURIComponent(goodName(name))}/json`) };
    } catch (e) {
      throw e.status === 404 ? new Problem(404, `There is no container ${name} on ${host}.`) : e;
    }
  }

  return {
    async overview() {
      const names = hosts.names();
      for (const host of kept.keys()) if (!names.includes(host)) kept.delete(host);
      const states = await Promise.all(names.map(look));
      return {
        docker: states.flatMap((state, i) => (state.list ?? []).map((c) => shape(names[i], state, c)).sort((a, b) => a.name.localeCompare(b.name))),
        sources: Object.fromEntries(states.map((state, i) => [names[i], { asOf: state.at === null ? null : new Date(state.at).toISOString(), error: state.error, late: state.error === tooLong(names[i]) && holds(state.at, now()), machine: state.machine?.seen ?? null, machineAt: state.machine?.seen ? new Date(state.machine.at).toISOString() : null }])),
      };
    },
    // It was taken out: another with the same name begins from nothing.
    forget(host) { kept.delete(host); },
    // As in the last list that was read, without asking again. null: not read yet.
    names: (host) => kept.get(host)?.list?.map(nameOf) ?? null,
    // What has versions to look for: an image of a registry that is not held to one digest.
    checkable: () => [...kept].flatMap(([host, state]) => (state.error ? [] : state.list ?? []).flatMap((c) => {
      const { image, tag, digest } = fullImage(c.Image);
      const digests = digestsOf(state, c, image);
      // Docker may give a digest to what was built on the host too. localhost is no registry.
      return tag && !digest && digests.length && !image.startsWith('localhost/') && !state.built.has(c.ImageID) ? [{ host, name: nameOf(c), image, tag, digest: digests[0], digests }] : [];
    })),
    state: (host) => ({ connected: kept.has(host) && of(host).at !== null && !of(host).error, error: kept.get(host)?.error ?? null }),
    async one(host, name) {
      const at = now();
      const { found } = await container(host, name);
      const seen = async () => (await look(host)).list?.find((c) => c.Id === found.Id);
      const state = of(host);
      let row = await seen();
      if (!row && !state.error) { // made after the last list
        this.changed(host);
        row = await seen();
      }
      if (!row) throw new Problem(503, state.error ?? `${name} is changing right now. Try again.`);
      const started = Date.parse(found.State?.StartedAt);
      return {
        ...shape(host, state, row),
        // The list may be a few seconds older than this answer.
        ...(found.State?.Status ? { status: status(found.State.Status), health: HEALTH.includes(found.State.Health?.Status) ? found.State.Health.Status : null } : {}),
        asOf: new Date(at).toISOString(),
        uptime: found.State?.Running && started > 0 ? Math.max(0, Math.round((now() - started) / 1000)) : null,
        mounts: (found.Mounts ?? []).map((m) => ({ type: m.Type, source: m.Type === 'volume' ? m.Name : m.Source, target: m.Destination, readOnly: m.RW === false })),
        networks: Object.entries(found.NetworkSettings?.Networks ?? {}).map(([network, n]) => ({ name: network, ip: n.IPAddress || null })),
      };
    },
    async power(host, name, action) {
      if (!Object.hasOwn(ACTIONS, action)) throw new Problem(400, 'The action must be start, stop or restart.');
      const { link, found } = await container(host, name);
      if (isMe(found.Id)) throw new Problem(409, 'This is the console itself. Switch it from the host.');
      if (operation(host, name)) throw new Problem(409, `${name} has an operation that did not finish.`);
      // Docker waits for the app to end by itself before it cuts it.
      const grace = number(found.Config?.StopTimeout) ?? 10;
      const timeout = (Math.min(Math.max(grace, 0), 300) + 30) * 1000;
      try {
        // The host's program does it, so that it never crosses with an operation that is beginning
        // there. Only a host that says it cannot run the program, and so has no operations, does it
        // through Docker. An answer that is not clear is never tried again another way.
        if (await link.hasProgram()) {
          const done = await link.ask('power', [found.Id, ACTIONS[action]], undefined, timeout + 25000);
          if (done.ok !== true) throw new Problem(502, `${host} did not say if it did it. Look at ${name} before you try again.`);
        } else await link.api('POST', `/containers/${found.Id}/${ACTIONS[action]}`, { timeout });
      } catch (e) {
        throw e.said ? new Problem(e.status, `Docker answered: ${e.said}`) : e; // only an administrator gets here
      } finally {
        this.changed(host);
      }
    },
    // `covered`: without the values of its own variables that look like a secret.
    async logs(host, name, lines = 200, covered = false) {
      if (!Number.isInteger(lines) || lines < 1 || lines > LINES) throw new Problem(400, `The number of lines must be between 1 and ${LINES}.`);
      const { link, found } = await container(host, name);
      const data = await link.api('GET', `/containers/${found.Id}/logs`, { query: { stdout: true, stderr: true, timestamps: true, tail: lines }, raw: true });
      const said = readLogs(data, found.Config?.Tty === true);
      if (!covered) return said;
      const hidden = secretsOf(found.Config?.Env);
      return said.map((l) => ({ ...l, text: hidden.reduce((text, value) => text.replaceAll(value, '***'), l.text) }));
    },
    // For the memory page: who uses it.
    async usage() {
      const { docker, sources } = await this.overview();
      return Object.entries(sources).map(([host, { error }]) => ({
        endpoint: host, error,
        containers: docker.filter((a) => a.host === host && a.status === 'running').map((a) => ({ name: a.name, project: a.project, memory: a.memory.used })),
      }));
    },
    changed(host) { of(host).stale = true; },
  };
}
