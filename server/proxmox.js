// One Proxmox server: its apps, their versions, its program, and what each request about it does.
import { makeApps } from './apps.js';
import { Problem } from './errors.js';
import { goodId } from './live.js';
import { makeTags } from './tags.js';
import { makeProgramCheck } from './version.js';
import { makeVersions, sorted } from './versions.js';

const RULES = {
  vmid: [/^[1-9]\d{2,8}$/, 'number of the container'],
  digest: [/^sha256:[0-9a-f]{64}$/, 'digest'],
  tag: [/^\w[\w.-]{0,127}$/, 'version'],
  image: [/^[a-z0-9][a-z0-9.:/_-]{0,254}$/, 'image'],
  volid: [/^[A-Za-z][\w.-]*:backup\/[\w./:-]+$/, 'backup'],
};
export function good(kind, value) {
  const [rule, name] = RULES[kind];
  if (!rule.test(String(value ?? ''))) throw new Problem(400, `The ${name} is not valid.`);
  return String(value);
}

export function firstFree(used, only) {
  const ranges = (only ?? '100-999999999').split(' ').map((r) => r.split('-').map(Number)).filter(([a]) => a);
  for (const [from, to = from] of ranges) for (let n = Math.max(from, 100); n <= to; n++) if (!used.has(n)) return n;
  return null;
}

// `busy(id)` says whether its program must be left as it is for now.
export function makeProxmox({ connection, store, live, program = {}, busy }) {
  const { id, link, pve, name } = connection;
  const ask = (verb, args, input) => link().ask(verb, args, input);
  const tags = makeTags({ link });
  const versions = makeVersions({ ask, store, tags: tags.read, file: `versions-${id}`, name: (app) => ({ server: id, vmid: app.vmid }), place: link });
  const apps = makeApps({ connection, versions, id });
  const programs = makeProgramCheck({ link, ...program, busy: () => busy(id) });
  return {
    id, connection, link, pve, name, ask, tags, versions, apps, programs,
    mayOpen: (vmid) => apps.mayOpen(vmid),
    mayStay: apps.mayStay,
    lookUp: (list) => versions.check(list.filter((a) => a.tag)),
    async lookWhenDue() {
      await apps.overview();
      const due = versions.due(apps.listed());
      if (due.length) await this.lookUp(due);
    },
    async mayAct(vmid) {
      const reason = await apps.mayAct(good('vmid', vmid));
      if (reason) throw new Problem(409, reason);
    },
    async change(verb, vmid, args, input, operation) {
      goodId(operation);
      const started = await live.start(id, verb, [good('vmid', vmid), ...args], input, operation);
      apps.changed(Number(vmid));
      return started;
    },
  };
}

// `find(id)` gives the server, or fails with 404.
export function proxmoxRoutes(route, find) {
  const on = (method, path, role, handler) => route(method, `/api/servers/:server/${path}`, role, (request) => handler(find(request.params.server), request));
  on('GET', 'apps/:vmid', 'viewer', async (s, { params, user }) => {
    const { health, ...seen } = await s.apps.one(good('vmid', params.vmid));
    return { ...seen, health: user.role === 'admin' ? health : null }; // its address may carry a key
  });
  on('GET', 'apps/:vmid/history', 'viewer', (s, { params, url }) => s.apps.history(good('vmid', params.vmid), url.searchParams.get('range') || 'day'));
  on('GET', 'apps/:vmid/tags', 'admin', async (s, { params }) => {
    await s.apps.overview();
    const mine = s.apps.listed().find((a) => a.vmid === Number(good('vmid', params.vmid)));
    if (!mine) throw new Problem(404, 'There is no such app.');
    if (!mine.image) throw new Problem(409, 'This app was added without an image, so it has no versions.');
    return { tags: sorted(await s.tags.list(mine.image)) };
  });
  on('GET', 'apps/:vmid/check', 'admin', (s, { params, url }) => s.ask('check', [good('vmid', params.vmid), good('tag', url.searchParams.get('tag'))]));
  on('POST', 'apps/:vmid/power', 'admin', async (s, { params, body }) => {
    await s.mayAct(params.vmid);
    find(s.id); // it may be on its way out by now
    await s.connection.pve().power(params.vmid, body.action);
    s.apps.changed(Number(params.vmid));
    return { ok: true };
  });
  // One command inside, for the agents. The host covers the secrets of the app in what it says.
  on('POST', 'apps/:vmid/execute', 'admin', (s, { params, body: { command, timeout = 60 } }) => {
    if (typeof command !== 'string' || !command.trim() || command.length > 16000) throw new Problem(400, 'The command is not valid.');
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300) throw new Problem(400, 'The time for the command must be between 1 and 300 seconds.');
    return s.link().execute(good('vmid', params.vmid), { command, timeout });
  });
  on('GET', 'apps/:vmid/backups', 'admin', (s, { params }) => s.ask('backups', [good('vmid', params.vmid)]));
  on('GET', 'apps/:vmid/variables', 'admin', (s, { params }) => s.ask('variables', [good('vmid', params.vmid)]));
  on('GET', 'candidates', 'admin', (s) => s.ask('candidates'));
  on('GET', 'candidates/:vmid', 'admin', async (s, { params, url }) => {
    const [image, tag] = ['image', 'tag'].map((k) => url.searchParams.get(k));
    if (tag && !image) throw new Problem(400, 'A version needs its image.');
    const found = await s.ask('identify', [good('vmid', params.vmid), ...(image ? [good('image', image)] : []), ...(tag ? [good('tag', tag)] : [])]);
    return { ...found, tags: sorted(found.tags) };
  });
  on('GET', 'candidates/:vmid/compare', 'admin', (s, { params, url }) => s.ask('compare', [
    good('vmid', params.vmid), good('image', url.searchParams.get('image')), good('digest', url.searchParams.get('digest'))]));
  on('GET', 'candidates/:vmid/version', 'admin', (s, { params, url }) => s.ask('find', [good('vmid', params.vmid), good('image', url.searchParams.get('image'))]));
  on('GET', 'image', 'admin', (s, { url }) => s.ask('inspect', [good('image', url.searchParams.get('image')), good('tag', url.searchParams.get('tag'))]));
  on('GET', 'options', 'admin', async (s) => {
    await s.apps.overview();
    const pve = s.connection.pve();
    const [storages, bridges, guests] = await Promise.all([
      pve.get('/nodes/localhost/storage'), pve.get('/nodes/localhost/network', { type: 'any_bridge' }), pve.get('/cluster/resources', { type: 'vm' })]);
    const main = bridges.find((b) => b.gateway) || {};
    return {
      storages: storages.filter((one) => one.active).map((one) => {
        const content = String(one.content).split(',');
        return { name: one.storage, type: one.type, free: one.avail, apps: content.includes('rootdir'), backups: content.includes('backup') };
      }).filter((one) => one.apps || one.backups),
      bridges: bridges.map((b) => b.iface).sort(),
      nextVmid: firstFree(new Set(guests.map((g) => Number(g.vmid))), s.apps.only()),
      gateway: main.gateway ?? null, prefix: main.cidr ? Number(main.cidr.split('/')[1]) : null,
    };
  });

  on('POST', 'apps/:vmid/rollback', 'admin', async (s, { params, body }) => {
    const mine = (await s.ask('apps')).apps.find((a) => a.vmid === Number(params.vmid));
    if (!mine) throw new Problem(404, 'There is no such app.');
    if (body.confirm !== mine.name) throw new Problem(400, `Type the name of the app, ${mine.name}, to go back.`);
    return s.change('rollback', params.vmid, [good('volid', body.volid)], undefined, body.id);
  });
  on('POST', 'apps/:vmid/delete', 'admin', async (s, { params, body }) => {
    const mine = (await s.ask('apps')).apps.find((a) => a.vmid === Number(params.vmid));
    if (!mine) throw new Problem(404, 'There is no such app.');
    if (body.confirm !== mine.name) throw new Problem(400, `Type the name of the app, ${mine.name}, to delete it.`);
    if ((body.uid ?? null) !== (mine.uid ?? null)) throw new Problem(409, 'This number now belongs to another app. Load the page again.');
    if (mine.running !== false) throw new Problem(409, `Turn ${mine.name} off before deleting it.`);
    return s.change('delete', params.vmid, [], { name: body.confirm, uid: mine.uid ?? null }, body.id);
  });
  on('POST', 'apps/:vmid/variables', 'admin', (s, { params, body: { id, ...wanted } }) => s.change('set-variables', params.vmid, [], wanted, id));
  on('POST', 'apps', 'admin', (s, { body: { id, vmid, ...wanted } }) => s.change('create', vmid, [], wanted, id));
  on('POST', 'apps/:vmid/enroll', 'admin', async (s, { params, body }) => {
    await s.ask('enroll', [good('vmid', params.vmid)], body);
    s.versions.forget(Number(params.vmid)); // it may be another image, or time may have passed without one
    s.apps.changed(Number(params.vmid));
    return s.apps.one(params.vmid);
  });
  on('DELETE', 'apps/:vmid/enroll', 'admin', async (s, { params }) => {
    await s.ask('unlist', [good('vmid', params.vmid)]);
    s.versions.forget(Number(params.vmid));
    s.apps.changed(Number(params.vmid));
    return { ok: true };
  });
}
