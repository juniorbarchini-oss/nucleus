// Who uses the memory: the OCI apps, and the Docker containers that Portainer sees.
import https from 'node:https';
import { Problem } from './errors.js';
import { limit } from './limit.js';
import { trusted } from './pve.js';

const TIMEOUT = 15000;
const AT_ONCE = 6;
// Docker with its socket or API, and Docker through a Portainer agent.
const DOCKER = [1, 2];
const PROJECT = 'com.docker.compose.project';

// Only our own words: a library's message could repeat the key.
const words = (e) => (e instanceof Problem ? e.message : `Portainer does not answer (${e.code || 'unknown error'}).`);

export function makePortainer({ url, token, fingerprint, timeout = TIMEOUT }) {
  const { hostname, port } = new URL(url);
  const queued = limit(AT_ONCE);

  // Stays inside this function, so the paths below are the only ones that exist.
  const get = (agent, path) => queued(() => new Promise((resolve, reject) => {
    const signal = AbortSignal.timeout(timeout);
    const fail = (e) => {
      if (signal.aborted) return reject(new Problem(503, 'Portainer does not answer (it took too long).'));
      // trusted() speaks of Proxmox.
      if (e instanceof Problem) return reject(new Problem(e.status, e.message.replace('Proxmox', 'Portainer')));
      reject(new Problem(503, words(e)));
    };
    try {
      https.get({ hostname: hostname.replace(/^\[|\]$/g, ''), port: port || 443, agent, path, signal, headers: { 'X-API-Key': token } }, async (res) => {
        try {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          if (res.statusCode === 401) throw new Problem(502, 'Portainer no longer accepts the console\'s key.');
          if (res.statusCode === 403) throw new Problem(502, 'Portainer does not let the console\'s key see this.');
          if (res.statusCode !== 200) throw new Problem(502, `Portainer answered with an error (${res.statusCode}).`);
          try {
            resolve(JSON.parse(Buffer.concat(chunks)));
          } catch {
            throw new Problem(502, 'Portainer gave an answer that could not be read.');
          }
        } catch (e) {
          fail(e);
        }
      }).on('error', fail);
    } catch (e) {
      fail(e);
    }
  }));
  async function list(agent, path) {
    const answer = await get(agent, path);
    if (!Array.isArray(answer)) throw new Problem(502, 'Portainer gave an answer that could not be read.');
    return answer;
  }

  async function memory(agent, base, id) {
    if (!/^[0-9a-f]{12,64}$/.test(id)) return null;
    try {
      return memoryOf(await get(agent, `${base}/${id}/stats?stream=false&one-shot=true`));
    } catch {
      return null;
    }
  }
  async function environment(agent, { Id, Name }, known) {
    const endpoint = String(Name);
    try {
      if (!Number.isSafeInteger(Id)) throw new Problem(502, 'Portainer gave an answer that could not be read.');
      const base = `/api/endpoints/${Id}/docker/containers`;
      const found = await list(agent, `${base}/json`);
      const ids = found.map((c) => c.Id);
      if (ids.some((id) => known.has(id))) return { endpoint, error: null, ids, containers: [] };
      const containers = await Promise.all(found.map(async (c) => ({
        name: c.Names?.[0]?.replace(/^\//, '') || String(c.Id).slice(0, 12),
        project: c.Labels?.[PROJECT] || null,
        memory: await memory(agent, base, c.Id),
      })));
      return { endpoint, error: null, ids, containers };
    } catch (e) {
      return { endpoint, error: words(e), ids: [], containers: [] };
    }
  }

  return {
    // `known`: containers someone else already read; a host that has one is not measured again.
    async containers(known = new Set()) {
      // Connections last one reading, so the certificate is checked again on the next.
      const agent = new https.Agent({ keepAlive: true });
      agent.createConnection = (_options, done) => {
        trusted(url, fingerprint).then((socket) => done(null, socket), done);
      };
      try {
        const endpoints = await list(agent, '/api/endpoints');
        return await Promise.all(endpoints.filter((e) => DOCKER.includes(e.Type)).map((e) => environment(agent, e, known)));
      } finally {
        agent.destroy();
      }
    },
  };
}

// The same figure as `docker stats`: without the file cache that the kernel can drop.
export function memoryOf(stats) {
  const { usage, stats: detail } = stats?.memory_stats ?? {};
  if (!Number.isFinite(usage)) return null;
  // Only cgroup v1 has the total_ figure; there, inactive_file leaves out the children.
  const inactive = [detail?.total_inactive_file, detail?.inactive_file].find((n) => n < usage);
  return inactive === undefined ? usage : usage - inactive;
}

const largest = (a, b) => (b.memory ?? -1) - (a.memory ?? -1);

// librenms_db -> db. A name that would be left without a word stays whole.
function partName(name, project) {
  const rest = project && /^[-_]/.test(name.slice(project.length)) && name.startsWith(project) ? name.slice(project.length + 1) : '';
  return /[a-z]/i.test(rest) ? rest : name;
}

export function group(docker, oci, hostName) {
  const groups = oci.map(({ name, memory }) => ({ name, kind: 'oci', where: hostName, memory, single: false, parts: [{ name, memory }] }));
  for (const { endpoint, containers } of docker) {
    const projects = new Map();
    for (const { name, project, memory } of containers) {
      // Without a project, a container is a group of its own, even if a project has its name.
      const key = project ?? Symbol(name);
      if (!projects.has(key)) projects.set(key, { name: project ?? name, parts: [] });
      projects.get(key).parts.push({ name: partName(name, project), memory });
    }
    for (const { name, parts } of projects.values()) {
      const memory = parts.some((p) => p.memory !== null) ? parts.reduce((sum, p) => sum + (p.memory ?? 0), 0) : null;
      groups.push({ name, kind: 'docker', where: endpoint, memory, single: parts.length === 1, parts: parts.sort(largest) });
    }
  }
  return {
    groups: groups.sort(largest),
    sources: [{ name: hostName, error: null }, ...docker.map(({ endpoint, error }) => ({ name: endpoint, error }))],
  };
}

// `own` gives the hosts the console reads by itself. Portainer may know them by another name, so
// they are recognised by their containers.
export function makeUsage({ portainer, own = async () => [], oci, hostName, now = Date.now, keep = 60000, patience = 5000 }) {
  let last = null;

  // One reading for everybody who asks meanwhile. A failure is not kept: the next one tries again.
  function docker(client, known) {
    if (last?.client === client && (last.at === null || now() - last.at < keep)) return last.reading;
    const mine = { client, at: null, reading: client.containers(known) };
    last = mine;
    mine.reading.then(() => { mine.at = now(); }, () => { if (last === mine) last = null; });
    return mine.reading;
  }

  return {
    async read() {
      const client = portainer();
      const [mine, apps] = await Promise.all([own(), oci()]);
      const seen = new Set(mine.flatMap((h) => h.ids));
      const names = new Set(mine.map((h) => h.endpoint));
      let found = [];
      let error = null;
      let timer;
      const late = new Promise((_done, fail) => { timer = setTimeout(() => fail(new Problem(503, 'Portainer is taking too long to answer.')), patience); });
      late.catch(() => {});
      try {
        if (client) found = (await Promise.race([docker(client, seen), late])).filter((e) => !(e.ids ?? []).some((id) => seen.has(id)) && !(names.has(e.endpoint) && !e.ids?.length));
      } catch (e) {
        error = words(e);
      } finally {
        clearTimeout(timer);
      }
      const answer = group([...mine, ...found], apps, hostName());
      if (error) answer.sources.push({ name: 'Portainer', error });
      return answer;
    },
  };
}
