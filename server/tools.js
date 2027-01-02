// What an AI agent can ask for. Each tool makes the same requests as the pages, so the checks are theirs.
// `kind`: read; change; risky (it can lose data or stop something); ask (the person must say yes every time).
import crypto from 'node:crypto';
import { Problem } from './errors.js';

const HOUR = 3600e3;
const REVIEWS = 200;
const PARTS = 40; // of each server, in the list of what takes room
const LETTERS = 'abcdefghijklmnopqrstuvwxyz234567';
// A part of an address. Dots alone would lead to another one.
const enc = (value) => (/^\.*$/.test(value) ? no('A value of the request is not valid.') : encodeURIComponent(value));
// The person had not run the command on the new server yet, or the name was not a good one: nothing was done.
const NOT_YET = /accepts? the (console's )?key|is not the one shown here|^The name must/;
const MB = (bytes) => (typeof bytes === 'number' ? Math.round(bytes / 2 ** 20) : null);
const GB = (bytes) => (typeof bytes === 'number' ? Math.round(bytes / 2 ** 30 * 10) / 10 : null);
const percent = (share) => (typeof share === 'number' ? Math.round(share * 1000) / 10 : null);
const code = () => Array.from(crypto.randomBytes(10), (b) => LETTERS[b % 32]).join('');
const no = (message, status = 400) => { throw new Problem(status, message); };
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

const text = (description, more) => ({ type: 'string', description, ...more });
const whole = (description, minimum, maximum) => ({ type: 'integer', description, minimum, maximum });
const list = (description, items = { type: 'string' }) => ({ type: 'array', description, items });
const fields = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const APP = text('Id from list_apps, such as oci:pve1:201 or docker:media:jellyfin. A name is enough when only one app has it');
const SERVER = text('Proxmox server: the id after "proxmox:" in list_servers');
const HOST = text('Docker host: the name after "docker:" in list_servers');
const CONFIRM = text('Its exact name');
const ENV = { type: 'object', description: 'Variables as NAME: value. Never a password or a key here: use generate for new ones, and the person types in the page of the app the ones that already exist', additionalProperties: { type: 'string' } };
const GENERATE = list('Names of variables that need a new secret. Nucleus makes a random value, which only the person can see, in the page of the app');
const HEALTH = {
  type: 'object', description: 'How to know that it works: {"type": "http", "url", "expect"?}, {"type": "tcp", "host", "port"} or {"type": "running"}. It must ask the own address of the app',
  properties: { type: text('Kind of check', { enum: ['http', 'tcp', 'running'] }), url: text('For http'), expect: text('Words that the page must have'), host: text('For tcp'), port: whole('For tcp', 1, 65535), timeout: whole('Seconds to wait for it', 1, 600) },
  required: ['type'],
};

const ociId = (a) => `oci:${a.server}:${a.vmid}`;
const dockerId = (a) => `docker:${a.host}:${a.name}`;
const running = (op) => op && { id: op.id, kind: op.kind, step: op.step, outcome: op.outcome };
const ociRow = (a) => ({
  id: ociId(a), name: a.name, status: a.status, managed: a.listed, image: a.image, version: a.tag, update: a.update?.tag ?? null, check_error: a.checkError ?? undefined,
  address: a.ip, url: a.url ?? undefined, memory_mb: MB(a.memory?.used), memory_limit_mb: MB(a.memory?.total), cpu_percent: percent(a.cpu), last_backup: a.lastBackup ?? null, operation: running(a.operation) ?? undefined,
});
const dockerRow = (a) => ({
  id: dockerId(a), name: a.name, status: a.status, health: a.health, project: a.project, image: a.image, version: a.tag, update: a.update?.tag ?? null,
  update_blocked: a.update?.blocked?.length ? a.update.blocked.map((p) => p.message) : undefined, check_error: a.checkError ?? undefined, ports: a.ports?.map((p) => p.public),
  memory_mb: MB(a.memory?.used), cpu_percent: percent(a.cpu), this_is_nucleus: a.self || undefined, operation: running(a.operation) ?? undefined,
});
const systemRow = ({ id, name, running: on, os, waiting, security, kept, broken, restart, error, checkedAt, operation }) => ({
  id, name, running: on, os, updates: waiting, security_updates: security, kept: kept?.length ? kept : undefined, broken: broken || undefined, restart_needed: restart, error: error ?? undefined, checked_at: checkedAt, operation: running(operation) ?? undefined });
const shownOperation = (op) => ({
  id: op.id, kind: op.kind, app: op.app ? dockerId(op.app) : op.server && op.vmid ? ociId(op) : undefined, system: op.system, name: op.name, version: op.tag ?? undefined,
  created: op.created, step: op.step, outcome: op.outcome, detail: op.detail || undefined });

export function makeTools({ now = Date.now, patience = 2000 } = {}) {
  // What an agent looked at before a change. The change is exactly that one, or the host refuses it.
  const reviews = new Map(); // id -> {agent, at, about, ...}
  function keep(agent, about, what) {
    for (const [id, r] of reviews) if (now() - r.at > HOUR || reviews.size >= REVIEWS) reviews.delete(id);
    const id = code();
    reviews.set(id, { agent, about, at: now(), ...what });
    return id;
  }
  // Good once, for who made it and for what it was about.
  function take(id, agent, about, how) {
    const found = reviews.get(id);
    if (!found || found.agent !== agent || found.about !== about || now() - found.at > HOUR) no(`That review is not valid any more. Call ${how} again.`, 409);
    reviews.delete(id);
    return found;
  }

  async function findApp(ask, id) {
    let [, kind, place, name] = /^(oci|docker):([^:]+):(.+)$/.exec(id) ?? [];
    if (!kind) {
      const { apps, docker } = await ask('GET', '/api/overview');
      const same = [...apps.map((a) => [ociId(a), a.name]), ...docker.map((a) => [dockerId(a), a.name])].filter(([one, called]) => called === id || one === id).map(([one]) => one);
      if (!same.length) no(`There is no app called ${id}. Look at list_apps.`, 404);
      if (same.length > 1) no(`Several apps are called ${id}: ${same.join(', ')}. Use the id.`, 409);
      [, kind, place, name] = /^(oci|docker):([^:]+):(.+)$/.exec(same[0]);
    }
    return { kind, place, name, id: `${kind}:${place}:${name}`, oci: kind === 'oci', path: kind === 'oci' ? `/api/servers/${enc(place)}/apps/${enc(name)}` : `/api/docker/${enc(place)}/${enc(name)}` };
  }
  const onlyOci = (app, what) => app.oci || no(`${what} is only for OCI apps. ${app.id} is a Docker app.`, 409);
  // Random values for the names asked, without writing over one that was given.
  function secrets(names = [], given = {}) {
    const twice = names.find((n) => Object.hasOwn(given, n));
    if (twice) no(`${twice} cannot be given and generated at the same time.`);
    return Object.fromEntries(names.map((n) => [n, crypto.randomBytes(24).toString('base64url')]));
  }
  const reviewed = (review, known) => ({
    saved: review.saved?.map(({ source, bytes }) => ({ source, mb: MB(bytes) })), not_saved: review.outside?.map(({ source, target, reason }) => ({ source, target, reason })),
    files_lost: review.changed, containers: review.services?.map((s) => s.container), stopped_meanwhile: review.helpers?.map((s) => s.container),
    problems: review.problems.map((p) => p.message), ...known,
  });
  // Which container it is and what it has. A number may belong to another one later.
  const stateOf = (app) => `${app.uid ?? ''} ${app.name} ${app.digest ?? ''}`;
  async function same(ask, app, was) {
    if (stateOf(await ask('GET', app.path)) !== was) no('The app changed since the review. Review it again.', 409);
  }
  const accept = (review) => ({ outside: [...new Set(review.outside.map((f) => f.source))], changed: review.changed });

  const tools = [
    // ---- looking ----
    {
      name: 'list_apps', schema: fields({ updates_only: { type: 'boolean', description: 'Only those with a newer version' } }),
      description: 'Every app that Nucleus sees, OCI containers of Proxmox and Docker containers: id, state, image, version, the newer version if there is one, memory and last backup. Sources that do not answer are in problems. Start here.',
      async run({ updates_only: only = false }, { ask }) {
        const seen = await ask('GET', '/api/overview');
        const problems = [
          ...Object.entries(seen.sources.proxmox).flatMap(([id, s]) => [s.proxmox, s.host].filter((x) => x.error).map((x) => `proxmox:${id}: ${x.error}`)),
          ...Object.entries(seen.sources.docker).filter(([, s]) => s.error).map(([id, s]) => `docker:${id}: ${s.error}`)];
        return { apps: [...seen.apps.map(ociRow), ...seen.docker.map(dockerRow)].filter((a) => !only || a.update), queue: seen.queue, problems: [...new Set(problems)] };
      },
    },
    {
      name: 'list_servers', schema: fields(),
      description: 'The Proxmox servers and the Docker hosts: id, if they answer, processor, memory and disks.',
      async run(_args, { ask }) {
        const [proxmox, docker, seen] = await Promise.all([ask('GET', '/api/servers'), ask('GET', '/api/docker/hosts'), ask('GET', '/api/overview').catch((e) => { if (e.status !== 503) throw e; return null; })]);
        const machine = (m) => m && { cpu_percent: percent(m.cpu), cores: m.cores, memory_used_gb: GB(m.memory?.used), memory_total_gb: GB(m.memory?.total), disks: m.storages?.map((s) => ({ name: s.name, used_gb: GB(s.used), total_gb: GB(s.total) })) };
        return {
          servers: [
            ...proxmox.map((s) => { const one = seen?.servers.find((x) => x.id === s.id); return { id: `proxmox:${s.id}`, name: s.name, address: s.host, connected: s.connected, version: one?.version, ...machine(one?.host) }; }),
            ...docker.map((h) => ({ id: `docker:${h.name}`, name: h.name, address: h.address, connected: h.connected, error: h.error ?? undefined, ...machine(seen?.sources.docker[h.name]?.machine) })),
          ],
        };
      },
    },
    {
      name: 'app_details', schema: fields({ app: APP }, ['app']), description: 'All about one app: disks or folders, networks, health, uptime, digest and the operation in progress.',
      async run({ app }, { ask }) {
        const one = await findApp(ask, app);
        const { spark: _s, ...seen } = await ask('GET', one.path);
        // The address of a check may carry a key, in any part of it.
        return { id: one.id, ...seen, ...(seen.health?.url ? { health: { type: 'http', address: new URL(seen.health.url).origin } } : {}) };
      },
    },
    {
      name: 'app_history', schema: fields({ app: APP, range: text('How long', { enum: ['hour', 'day', 'week', 'month'] }) }, ['app']), description: 'Processor, memory, network and disk of an OCI app over time.',
      async run({ app, range = 'day' }, { ask }) {
        const one = await findApp(ask, app);
        onlyOci(one, 'The history');
        return ask('GET', `${one.path}/history?range=${range}`);
      },
    },
    {
      name: 'app_logs', schema: fields({ app: APP, lines: whole('How many of the last lines, 100 if not said', 1, 2000) }, ['app']),
      description: 'The last lines that a Docker app wrote. Values of its variables with names such as PASSWORD or TOKEN come as ***, but there may be others: never repeat one. For an OCI app, use run_command to read its files.',
      async run({ app, lines = 100 }, { ask }) {
        const one = await findApp(ask, app);
        if (one.oci) no('Nucleus has no log of an OCI app. Read its files with run_command.', 409);
        const said = await ask('GET', `${one.path}/logs?lines=${lines}&covered=1`);
        return said.lines.map((l) => `${l.t ?? ''} ${l.stream === 'stderr' ? 'E' : ' '} ${l.text}`).join('\n') || 'It wrote nothing.';
      },
    },
    {
      name: 'app_versions', schema: fields({ app: APP }, ['app']), description: 'The published versions that an app can change to, the newest first.',
      async run({ app }, { ask }) {
        const { tags } = await ask('GET', `${(await findApp(ask, app)).path}/tags`);
        return { versions: tags.slice(0, 100), more: Math.max(0, tags.length - 100) || undefined };
      },
    },
    {
      name: 'list_backups', schema: fields({ app: APP }, ['app']), description: 'The backups that an app can go back to with rollback_app, the newest first.',
      async run({ app }, { ask }) {
        const one = await findApp(ask, app);
        if (one.oci) return { backups: (await ask('GET', `${one.path}/backups`)).backups.map((b) => ({ backup: b.volid, time: b.time, version: b.tag })) };
        const { saves, kept } = await ask('GET', `${one.path}/saves`);
        return { backups: saves.map((s) => ({ backup: s.id, time: s.time, version: s.tag, mb: MB(s.bytes) })), kept: kept?.length ? kept : undefined };
      },
    },
    {
      name: 'list_variables', schema: fields({ app: APP }, ['app']), description: 'The names of the variables of an OCI app, and which come from its image. Values are never given.',
      async run({ app }, { ask }) {
        const one = await findApp(ask, app);
        onlyOci(one, 'The list of variables');
        const { env, image } = await ask('GET', `${one.path}/variables`);
        return { variables: Object.keys(env).sort().map((name) => ({ name, from_image: image.includes(name) })) };
      },
    },
    {
      name: 'list_systems', schema: fields(), description: 'The Debian systems under Docker and in full containers: updates waiting, how many are of security, and if a restart is needed.',
      run: async (_args, { ask }) => ({ systems: (await ask('GET', '/api/systems')).systems.map(systemRow) }),
    },
    {
      name: 'system_details', schema: fields({ system: text('Id from list_systems') }, ['system']), description: 'One Debian system with each package that waits.',
      async run({ system }, { ask }) {
        const seen = await ask('GET', `/api/systems/${enc(system)}`);
        return { ...systemRow(seen), packages: seen.updates };
      },
    },
    {
      name: 'list_operations', schema: fields({ limit: whole('How many, 20 if not said', 1, 200) }), description: 'The latest changes, by anybody: updates, rollbacks, new and deleted apps, restarts.',
      async run({ limit = 20 }, { ask }) {
        const { operations, sources } = await ask('GET', '/api/operations');
        const errors = { ...sources.proxmox, ...sources.docker };
        return { operations: operations.slice(0, limit).map(shownOperation), problems: Object.keys(errors).length ? errors : undefined };
      },
    },
    {
      name: 'operation', schema: fields({ id: text('Id of the operation'), from: whole('First line of the log to give, 1 if not said', 1, 999999999), wait: whole('Seconds to wait for it to end, 0 if not said', 0, 50) }, ['id']),
      description: 'How a change is going, with its log. Use wait instead of asking many times. outcome is null while it runs; needs-attention means that a person has to look.',
      async run({ id, from = 1, wait: seconds = 0 }, { ask }) {
        const until = now() + seconds * 1000;
        for (;;) {
          let seen;
          try {
            seen = await ask('GET', `/api/operations/${enc(id)}?from=${from}`);
          } catch (e) {
            const queued = (await ask('GET', '/api/overview').catch(() => null))?.queue.find((q) => q.id === id);
            if (!queued) throw e;
            if (!['waiting', 'running'].includes(queued.state)) return { id, app: ociId(queued), version: queued.tag, outcome: queued.state, detail: queued.error };
            seen = { id, kind: 'update', server: queued.server, vmid: queued.vmid, name: queued.name, tag: queued.tag, step: queued.state, outcome: null, events: [] };
          }
          if (seen.outcome || now() >= until) return { ...shownOperation(seen), log: seen.events.map((e) => `${e.n} [${e.step}] ${e.text}`) };
          await wait(patience);
        }
      },
    },
    {
      name: 'storage', schema: fields({ server: text('Only one, by its id in list_servers') }), description: 'Disks of each server and what takes the room, the largest first. Measured every 6 hours; measure_storage does it now.',
      async run({ server }, { ask }) {
        const wanted = server?.replace(':', '/');
        const { servers } = await ask('GET', '/api/storage');
        const found = servers.filter((s) => !wanted || s.id === wanted);
        if (!found.length) no('There is no such server. Look at list_servers.', 404);
        return {
          servers: found.map((s) => ({
            id: s.id.replace('/', ':'), measured_at: s.at, measuring: s.measuring, error: s.error ?? undefined, total_gb: GB(s.total), used_gb: GB(s.used), apps_gb: GB(s.apps), free_gb: GB(s.free), removable: s.unused ? { ...s.unused, bytes: undefined, gb: GB(s.unused.bytes) } : undefined,
            disks: s.disks?.map((d) => ({ names: d.names, total_gb: GB(d.total), used_gb: GB(d.used), free_gb: GB(d.free) })),
            largest: [...(s.parts ?? [])].sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0)).slice(0, PARTS).map((p) => ({ kind: p.kind, what: p.source ?? p.path, app: p.vmid ? `oci:${s.id.split('/')[1]}:${p.vmid}` : undefined, users: p.users, gb: GB(p.bytes) })),
          })),
        };
      },
    },
    {
      name: 'memory_usage', schema: fields(), description: 'Who uses the memory, the largest first.',
      async run(_args, { ask }) {
        const { groups, sources } = await ask('GET', '/api/usage');
        return { groups: groups.map(({ memory, parts, ...g }) => ({ ...g, memory_mb: MB(memory), parts: parts?.length > 1 ? parts.map((p) => ({ name: p.name, memory_mb: MB(p.memory) })) : undefined })), problems: sources.filter((s) => s.error) };
      },
    },
    { name: 'nucleus_version', schema: fields(), description: 'The version of Nucleus, if there is a newer one, and the app that runs it.', run: (_args, { ask }) => ask('GET', '/api/version') },
    {
      name: 'list_unused', schema: fields({ host: HOST }, ['host']), description: 'Images and volumes that nothing uses on a Docker host. It may take minutes. The look it gives is what remove_unused needs.',
      async run({ host }, { ask, agent }) {
        const { at, place, images, volumes } = await ask('GET', `/api/docker/hosts/${enc(host)}/unused`);
        return {
          look: keep(agent, `unused ${host}`, { place, images, volumes }), at,
          images: images.map((i) => ({ id: i.id, tags: i.tags, names: i.names, mb: MB(i.own), kept_to_go_back: i.keeps.length ? i.keeps.map((k) => ({ app: k.app, saved_mb: MB(k.saved), also: k.also })) : undefined, removable: Boolean(i.revision) })),
          volumes: volumes.map((v) => ({ name: v.name, project: v.project, mb: MB(v.bytes), files: v.files, newest: v.newest && new Date(v.newest * 1000).toISOString(), inside: v.inside, watchers: v.watchers?.length ? v.watchers : undefined, removable: Boolean(v.revision) })),
        };
      },
    },

    // ---- changes ----
    {
      name: 'check_updates', kind: 'change', schema: fields({ app: APP, system: text('Id from list_systems') }), target: (a) => a.app ?? a.system ?? 'all',
      description: 'Looks now for new versions: of one app, of one Debian system, or of everything if nothing is said. It installs nothing. Everything may take minutes.',
      async run({ app, system }, { ask }) {
        if (app && system) no('Say an app or a system, not both.');
        if (system) return { systems: (await ask('POST', '/api/systems/check', { system })).systems.filter((s) => s.id === system).map(systemRow) };
        const one = app && await findApp(ask, app);
        const body = !one ? {} : one.oci ? { server: one.place, vmid: Number(one.name) } : { host: one.place, name: one.name };
        const [{ checked }, systems] = await Promise.all([ask('POST', '/api/versions/check', body), one ? null : ask('POST', '/api/systems/check', {})]);
        const { apps, docker } = await ask('GET', '/api/overview');
        const mine = [...apps.map(ociRow), ...docker.map(dockerRow)].filter((a) => a.update && (!one || a.id === one.id));
        return { checked: checked.length, errors: checked.filter((c) => c.error).map((c) => ({ app: c.host ? dockerId(c) : ociId(c), error: c.error })), updates: mine.map(({ id, version, update, update_blocked: blocked }) => ({ id, version, update, update_blocked: blocked })), systems: systems?.systems.map(systemRow) };
      },
    },
    {
      name: 'review_update', schema: fields({ app: APP, version: text('Version to change to. The newer one that was found if not said') }, ['app']),
      description: 'What an update would do, without changing anything: what is saved before, what is not, and what stops it. Tell the person what is not saved. The review it gives is what update_app needs, and it is good for one hour.',
      async run({ app, version }, { ask, agent }) {
        const one = await findApp(ask, app);
        const seen = await ask('GET', one.path);
        const tag = version ?? seen.update?.tag;
        if (!tag) no(`Nothing newer than ${seen.tag ?? 'the installed version'} was found for ${seen.name}. Use check_updates, or say a version.`, 409);
        if (one.oci) {
          const found = await ask('GET', `${one.path}/check?tag=${enc(tag)}`);
          const clear = !found.problems.length;
          return { app: one.id, from: seen.tag, to: found.tag, same_as_installed: !found.update || undefined, saved: 'The whole app, in a backup.', problems: found.problems.map((p) => p.message), review: clear ? keep(agent, `update ${one.id}`, { tag: found.tag, digest: found.digest, was: stateOf(seen) }) : null };
        }
        const found = await ask('GET', `${one.path}/review?tag=${enc(tag)}`);
        const clear = !found.problems.length;
        return reviewed(found, { app: one.id, from: seen.tag, to: found.to.tag, review: clear ? keep(agent, `update ${one.id}`, { tag: found.to.tag, digest: found.to.digest, revision: found.revision, accept: accept(found) }) : null });
      },
    },
    {
      name: 'update_app', kind: 'change', schema: fields({ app: APP, review: text('From review_update') }, ['app', 'review']), target: (a) => a.app,
      description: 'Updates an app to the version of its review. It is saved first, and goes back by itself if it does not start well. Updates of the same Proxmox server wait for each other.',
      async run({ app, review }, { ask, agent }) {
        const one = await findApp(ask, app);
        const { tag, digest, revision, accept: agreed, was } = take(review, agent, `update ${one.id}`, 'review_update');
        const id = code();
        if (!one.oci) return ask('POST', `${one.path}/update`, { id, tag, digest, revision, accept: agreed });
        await same(ask, one, was);
        const { queue } = await ask('POST', '/api/queue', { items: [{ id, server: one.place, vmid: Number(one.name), tag, digest }] });
        // The same build may already be waiting, asked by somebody else: then it is that one.
        const others = queue.filter((q) => q.server === one.place && q.vmid === Number(one.name) && ['waiting', 'running'].includes(q.state));
        const mine = queue.find((q) => q.id === id) ?? others.find((q) => q.tag === tag) ?? (others.length === 1 ? others[0] : no('This build is already in the queue. Look at queue in list_apps.', 409));
        return { operation: mine.id, state: mine.state };
      },
    },
    {
      name: 'cancel_queued_update', kind: 'change', schema: fields({ id: text('Id of the operation') }, ['id']), target: (a) => a.id, description: 'Takes out of the queue an update that has not started.',
      run: ({ id }, { ask }) => ask('DELETE', `/api/queue/${enc(id)}`),
    },
    {
      name: 'review_rollback', schema: fields({ app: APP, backup: text('From list_backups') }, ['app', 'backup']),
      description: 'What going back to a backup would do. It may take minutes. The review it gives is what rollback_app needs.',
      async run({ app, backup }, { ask, agent }) {
        const one = await findApp(ask, app);
        const about = `rollback ${one.id}`;
        const warning = 'The data goes back too: everything written since that backup is lost.';
        if (one.oci) {
          const found = (await ask('GET', `${one.path}/backups`)).backups.find((b) => b.volid === backup) ?? no('There is no such backup. Look at list_backups.', 404);
          return { app: one.id, to: found.tag, time: found.time, warning, problems: [], review: keep(agent, about, { volid: found.volid, was: stateOf(await ask('GET', one.path)) }) };
        }
        const found = await ask('GET', `${one.path}/review?save=${enc(backup)}`);
        return reviewed(found, { app: one.id, to: found.to.tag, warning, review: found.problems.length ? null : keep(agent, about, { save: found.to.save, revision: found.revision, accept: accept(found) }) });
      },
    },
    {
      name: 'rollback_app', kind: 'risky', schema: fields({ app: APP, review: text('From review_rollback'), confirm: CONFIRM }, ['app', 'review', 'confirm']), target: (a) => a.app,
      description: 'Takes an app back to a backup, with its data as it was then: what was written since is lost.',
      async run({ app, review, confirm }, { ask, agent }) {
        const one = await findApp(ask, app);
        const { volid, save, revision, accept: agreed, was } = take(review, agent, `rollback ${one.id}`, 'review_rollback');
        if (one.oci) await same(ask, one, was);
        return ask('POST', `${one.path}/rollback`, one.oci ? { id: code(), volid, confirm } : { id: code(), save, confirm, revision, accept: agreed });
      },
    },
    {
      name: 'power_app', kind: 'risky', schema: fields({ app: APP, action: text('stop ends it in order; cut is a power cut, only for an OCI app that does not stop', { enum: ['start', 'stop', 'restart', 'cut'] }) }, ['app', 'action']), target: (a) => `${a.app} ${a.action}`,
      description: 'Starts, stops or restarts an app.',
      async run({ app, action }, { ask }) {
        const one = await findApp(ask, app);
        if (action === 'cut') onlyOci(one, 'The power cut');
        const said = one.oci ? { start: 'start', stop: 'shutdown', restart: 'reboot', cut: 'stop' }[action] : action;
        return ask('POST', `${one.path}/power`, { action: said });
      },
    },
    {
      name: 'run_command', kind: 'risky', schema: fields({ app: APP, command: text('A line for /bin/sh'), timeout: whole('Seconds, 60 if not said', 1, 300) }, ['app', 'command']), target: (a) => `${a.app}: ${/^\s*([\w./-]{1,60})(?=\s|$)/.exec(a.command)?.[1] ?? 'a command'}`,
      description: 'Runs a command as root inside an OCI app that is on, and gives its output and its code. Values of its variables with names such as PASSWORD or TOKEN come as ***. What it leaves in the background goes on. To delete data with it, the person must say yes first.',
      async run({ app, command, timeout = 60 }, { ask }) {
        const one = await findApp(ask, app);
        onlyOci(one, 'Running a command');
        const { code: ended, output, cut } = await ask('POST', `${one.path}/execute`, { command, timeout });
        return { code: ended, output, cut: cut || undefined };
      },
    },
    {
      name: 'set_variables', kind: 'change', schema: fields({ app: APP, set: ENV, generate: GENERATE, remove: list('Names to take out') }, ['app']), target: (a) => `${a.app}: ${[...Object.keys(a.set ?? {}), ...a.generate ?? [], ...a.remove ?? []].join(', ')}`.slice(0, 300),
      description: 'Changes variables of an OCI app, which restarts. The others stay as they are.',
      async run({ app, set = {}, generate = [], remove = [] }, { ask }) {
        const one = await findApp(ask, app);
        onlyOci(one, 'Changing variables');
        const made = secrets(generate, set);
        if (!Object.keys({ ...set, ...made }).length && !remove.length) no('Say what to change.');
        const { revision } = await ask('GET', `${one.path}/variables`);
        return { ...await ask('POST', `${one.path}/variables`, { id: code(), revision, set: { ...set, ...made }, remove }), generated: generate.length ? generate : undefined };
      },
    },
    {
      name: 'update_system', kind: 'change', schema: fields({ system: text('Id from list_systems') }, ['system']), target: (a) => a.system,
      description: 'Installs every package that waits in a Debian system. A container gets a snapshot first. It does not restart the system.',
      run: ({ system }, { ask }) => ask('POST', `/api/systems/${enc(system)}/update`, { id: code() }),
    },
    {
      name: 'restart_system', kind: 'risky', schema: fields({ system: text('Id from list_systems'), confirm: CONFIRM }, ['system', 'confirm']), target: (a) => a.system,
      description: 'Restarts a Debian system. On a Docker host all its apps stop meanwhile, and Nucleus too if it runs there.',
      run: ({ system, confirm }, { ask }) => ask('POST', `/api/systems/${enc(system)}/restart`, { id: code(), confirm }),
    },
    {
      name: 'measure_storage', kind: 'change', schema: fields({ server: text('Only one, by its id in list_servers') }), target: (a) => a.server ?? 'all', description: 'Measures the disks now, without waiting for it. Look later at storage.',
      run: ({ server }, { ask }) => ask('POST', '/api/storage/measure', server ? { server: server.replace(':', '/') } : {}),
    },

    // ---- containers that exist and are not managed yet ----
    { name: 'list_importable', schema: fields({ server: SERVER }, ['server']), description: 'OCI containers of a Proxmox server that Nucleus does not manage yet.', run: ({ server }, { ask }) => ask('GET', `/api/servers/${enc(server)}/candidates`) },
    {
      name: 'identify_importable', schema: fields({ server: SERVER, vmid: whole('Number of the container', 100, 999999999), image: text('Image, if it is known'), version: text('Version, if it is known') }, ['server', 'vmid']),
      description: 'What Nucleus works out by itself about a container, to import it. The person confirms the image and the version.',
      async run({ server, vmid, image, version }, { ask }) {
        const query = new URLSearchParams({ ...(image ? { image } : {}), ...(version ? { tag: version } : {}) });
        const found = await ask('GET', `/api/servers/${enc(server)}/candidates/${vmid}?${query}`);
        return { ...found, tags: found.tags.slice(0, 50) };
      },
    },
    {
      name: 'find_installed_version', schema: fields({ server: SERVER, vmid: whole('Number of the container', 100, 999999999), image: text('Its image') }, ['server', 'vmid', 'image']),
      description: 'Compares the files of a container with the published versions of an image and says which one it is. Up to 2 minutes.',
      run: ({ server, vmid, image }, { ask }) => ask('GET', `/api/servers/${enc(server)}/candidates/${vmid}/version?image=${enc(image)}`),
    },
    {
      name: 'import_app', kind: 'change', schema: fields({ server: SERVER, vmid: whole('Number of the container', 100, 999999999), image: text('Leave it out, with version and digest, to manage it without updates'), version: text('From identify_importable'), digest: text('From identify_importable'), health: HEALTH, backup_storage: text('From identify_importable'), stage_storage: text('From identify_importable') }, ['server', 'vmid', 'health', 'backup_storage']), target: (a) => `oci:${a.server}:${a.vmid}`,
      description: 'Starts managing a container that exists. The container is not touched.',
      async run({ server, vmid, image, version, digest, health, backup_storage: backups, stage_storage: stage }, { ask }) {
        if (image && !(version && digest && stage)) no('With an image, version, digest and stage_storage are needed.');
        const { spark: _s, ...made } = await ask('POST', `/api/servers/${enc(server)}/apps/${vmid}/enroll`, image ? { image, tag: version, digest, health, backup_storage: backups, stage_storage: stage } : { image: null, health, backup_storage: backups });
        return made;
      },
    },
    {
      name: 'stop_managing_app', kind: 'change', schema: fields({ app: APP }, ['app']), target: (a) => a.app, description: 'Nucleus forgets an OCI app. The container goes on as it is, and can be imported again.',
      async run({ app }, { ask }) {
        const one = await findApp(ask, app);
        onlyOci(one, 'This');
        return ask('DELETE', `${one.path}/enroll`);
      },
    },

    // ---- creating and deleting: the person says yes each time ----
    { name: 'search_images', schema: fields({ query: text('Between 2 and 60 letters') }, ['query']), description: 'Looks for an image in Docker Hub.', run: ({ query }, { ask }) => ask('GET', `/api/images?q=${enc(query)}`) },
    {
      name: 'image_details', schema: fields({ server: SERVER, image: text('With its registry, such as docker.io/library/redis'), version: text('Tag') }, ['server', 'image', 'version']),
      description: 'What an image needs: folders with data, ports, variables with the values that it brings, and its user.', run: ({ server, image, version }, { ask }) => ask('GET', `/api/servers/${enc(server)}/image?image=${enc(image)}&tag=${enc(version)}`),
    },
    { name: 'create_options', schema: fields({ server: SERVER }, ['server']), description: 'What can be chosen to create an app on a Proxmox server: storages with their free bytes, bridges, gateway and next free number.', run: ({ server }, { ask }) => ask('GET', `/api/servers/${enc(server)}/options`) },
    {
      name: 'create_app', kind: 'ask', target: (a) => `${a.name} on ${a.server}`,
      schema: fields({
        server: SERVER, name: text('Letters, numbers and dashes'), image: text('With its registry, such as docker.io/library/redis'), version: text('Tag'), ip: text('Its own fixed address with the prefix, such as 192.0.2.20/24. It must be free'),
        storage: text('For its disks, from create_options'), backup_storage: text('From create_options'), rootfs_gb: whole('System disk', 1, 1024), memory_mb: whole('Memory', 16, 1048576), cores: whole('Processors, 1 if not said', 1, 128),
        disks: list('One for each folder with data. Empty only if it keeps none', fields({ path: text('Folder inside the app'), gb: whole('Size', 1, 65536) }, ['path', 'gb'])), not_important: list('Folders of the image whose data may be lost in an update'),
        health: HEALTH, variables: ENV, generate: GENERATE, vmid: whole('Number of the container. The next free one if not said', 100, 999999999), bridge: text('The only one if not said'), gateway: text('The one of the server if not said'),
      }, ['server', 'name', 'image', 'version', 'ip', 'storage', 'backup_storage', 'rootfs_gb', 'memory_mb', 'disks', 'health']),
      description: 'Creates an OCI app on a Proxmox server and starts it. If it does not work, everything it made is removed. Look first at create_options and image_details, and tell the person the server, the image and version, the address, the memory and the disks. Docker apps cannot be created from Nucleus.',
      async run(a, { ask }) {
        const made = secrets(a.generate, a.variables);
        const [options, { digest }] = await Promise.all([ask('GET', `/api/servers/${enc(a.server)}/options`), ask('GET', `/api/servers/${enc(a.server)}/image?image=${enc(a.image)}&tag=${enc(a.version)}`)]);
        const bridge = a.bridge ?? (options.bridges.length === 1 ? options.bridges[0] : no(`Say which bridge: ${options.bridges.join(', ')}.`));
        const vmid = a.vmid ?? options.nextVmid ?? no('There is no free number on that server. Say one.', 409);
        const gateway = a.gateway ?? options.gateway ?? no('Say the gateway.');
        const done = await ask('POST', `/api/servers/${enc(a.server)}/apps`, {
          id: code(), vmid, name: a.name, image: a.image, tag: a.version, digest, storage: a.storage, backup_storage: a.backup_storage, rootfs_gb: a.rootfs_gb, memory_mb: a.memory_mb, cores: a.cores ?? 1,
          bridge, ip: a.ip, gateway, env: { ...a.variables, ...made }, mounts: a.disks, ephemeral: a.not_important ?? [], stateless: !a.disks.length, health: a.health,
        });
        return { ...done, app: `oci:${a.server}:${vmid}`, generated: a.generate?.length ? a.generate : undefined };
      },
    },
    {
      name: 'delete_app', kind: 'ask', schema: fields({ app: APP, confirm: CONFIRM }, ['app', 'confirm']), target: (a) => a.app,
      description: 'Erases an OCI app and its disks. It must be off. A protected backup of all of it is made first, and stays. Docker apps cannot be deleted from Nucleus.',
      async run({ app, confirm }, { ask }) {
        const one = await findApp(ask, app);
        onlyOci(one, 'Deleting');
        const { uid } = await ask('GET', one.path);
        return ask('POST', `${one.path}/delete`, { id: code(), uid, confirm });
      },
    },
    {
      name: 'remove_unused', kind: 'ask', schema: fields({ host: HOST, look: text('From list_unused'), images: list('Ids of images'), volume: text('Name of one volume, alone') }, ['host', 'look']), target: (a) => `${a.host}: ${a.volume ?? `${a.images?.length ?? 0} images`}`,
      description: 'Erases images, or one volume, that nothing uses on a Docker host. THERE IS NO BACKUP. An image that is kept to go back also takes the data saved with it. Tell the person each thing and its size.',
      async run({ host, look, images = [], volume }, { ask, agent }) {
        if (Boolean(images.length) === Boolean(volume)) no('Say some images, or one volume.');
        const seen = take(look, agent, `unused ${host}`, 'list_unused');
        const revisionOf = (found, what) => found?.revision ?? no(`${what} was not in that look, or cannot be removed from here.`, 409);
        const items = volume ? [{ name: volume, revision: revisionOf(seen.volumes.find((v) => v.name === volume), volume) }] : images.map((id) => ({ id, revision: revisionOf(seen.images.find((i) => i.id === id), id) }));
        return ask('POST', `/api/docker/hosts/${enc(host)}/unused/remove`, { kind: volume ? 'volumes' : 'images', items, place: seen.place });
      },
    },
    {
      name: 'look_at_new_server', kind: 'change', target: (a) => a.address, schema: fields({ kind: text('What it is', { enum: ['proxmox', 'docker'] }), address: text('IP or name'), url: text('Of the web page of Proxmox, only if it is not https://address:8006'), port: whole('Of SSH, 22 if not said', 1, 65535) }, ['kind', 'address']),
      description: 'First step to add a server. It gives the identity of the machine, which the person must confirm, and a command that the person runs there once as root. Do not run that command yourself. Then, connect_server within 15 minutes.',
      async run({ kind, address, url, port = 22 }, { ask, agent }) {
        const where = kind === 'proxmox' ? { url: url ?? `https://${address}:8006`, host: address, port } : { address, port };
        const seen = await ask('POST', kind === 'proxmox' ? '/api/servers/probe' : '/api/docker/hosts/probe', where);
        return {
          look: keep(agent, 'server', { kind, body: kind === 'proxmox' ? { url: seen.url, host: seen.host, port: seen.port, certificate: seen.certificate.fingerprint, hostKey: seen.hostKey, publicKey: seen.publicKey } : { ...where, hostKey: seen.hostKey, publicKey: seen.publicKey } }),
          identity: seen.hostKey, certificate: seen.certificate, suggested_name: seen.name || undefined, command: seen.command,
        };
      },
    },
    {
      name: 'connect_server', kind: 'ask', schema: fields({ look: text('From look_at_new_server'), name: text('For a Docker host: how to call it') }, ['look']), target: (a) => a.name ?? 'new server',
      description: 'Adds the server of look_at_new_server, after the person confirmed its identity and ran the command there. It may take 5 minutes.',
      async run({ look, name }, { ask, agent }) {
        if (reviews.get(look)?.kind === 'docker' && !name) no('Say how to call this Docker host.');
        const found = take(look, agent, 'server', 'look_at_new_server');
        const { kind, body } = found;
        try {
          return await ask('POST', kind === 'proxmox' ? '/api/servers' : '/api/docker/hosts', kind === 'proxmox' ? body : { ...body, name });
        } catch (e) {
          // The person had not run the command yet: the same look is still good, for the time it had.
          if (NOT_YET.test(e.message)) reviews.set(look, found);
          throw e;
        }
      },
    },
    {
      name: 'remove_server', kind: 'ask', schema: fields({ server: text('Id from list_servers, such as proxmox:pve1 or docker:media'), confirm: text('The same id again') }, ['server', 'confirm']), target: (a) => a.server,
      description: 'Takes a server out of Nucleus. Its apps go on as they are. If it gives a command, the person runs it there to finish.',
      async run({ server, confirm }, { ask }) {
        const [, kind, name] = /^(proxmox|docker):(.+)$/.exec(server) ?? no('The id must be as in list_servers.');
        if (confirm !== server) no(`Repeat ${server} in confirm to take it out.`);
        return ask('DELETE', kind === 'proxmox' ? `/api/servers/${enc(name)}` : `/api/docker/hosts/${enc(name)}`);
      },
    },
  ];
  return tools.map((tool) => ({ kind: 'read', ...tool }));
}
