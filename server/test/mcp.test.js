import test from 'node:test';
import assert from 'node:assert/strict';
import { misfit } from '../mcp.js';
import { makeTools } from '../tools.js';
import { PASSWORD, start } from './helper.js';
import { DIGEST, withServer } from './whole.js';

// An agent with its own token, as it talks to the console.
async function agent(c, name = 'Claude', cookie = c.cookie) {
  const made = (await c.call('POST', '/api/agents', { body: { name }, cookie })).body;
  const send = async (body, headers = {}) => {
    const res = await fetch(`${c.base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: `Bearer ${made.token}`, ...headers }, body: JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  };
  let id = 0;
  const ask = async (method, params) => (await send({ jsonrpc: '2.0', id: ++id, method, params })).body;
  // What the tool said: its value, or the words of its error.
  const use = async (tool, args = {}) => {
    const { result } = await ask('tools/call', { name: tool, arguments: args });
    return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
  };
  return { ...made, send, ask, use };
}

test('a token is shown once, kept as a hash, and stops working when it is removed', async (t) => {
  const c = await start(t);
  const cookie = await c.setup();
  const one = await agent(c, 'Claude', cookie);
  assert.match(one.token, /^nucleus_[\w-]{43}$/);
  const { body, text } = await c.call('GET', '/api/agents', { cookie });
  assert.deepEqual([body.tokens.map((k) => k.name), body.activity], [['Claude'], []]);
  assert.ok(!text.includes(one.token) && !text.includes('hash'));
  assert.ok(!JSON.stringify(c.store.read('agents')).includes(one.token));
  assert.equal((await one.ask('ping')).id, 1);
  assert.ok((await c.call('GET', '/api/agents', { cookie })).body.tokens[0].lastUsed);
  for (const name of ['claude', '', ' ', 5, 'a\nb', 'x'.repeat(41)]) assert.equal((await c.call('POST', '/api/agents', { body: { name }, cookie })).status, 400, String(name));
  assert.equal((await c.call('DELETE', `/api/agents/${one.id}`, { cookie })).status, 200);
  assert.equal((await one.send({ jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  assert.equal((await c.call('DELETE', `/api/agents/${one.id}`, { cookie })).status, 404);
});

test('only an admin sees or makes tokens, and a token is not a session', async (t) => {
  const c = await start(t);
  const cookie = await c.setup();
  await c.call('POST', '/api/users', { body: { name: 'eve', password: PASSWORD, role: 'viewer' }, cookie });
  const eve = await c.signIn('eve');
  for (const [method, url] of [['GET', '/api/agents'], ['POST', '/api/agents'], ['DELETE', '/api/agents/x']]) {
    assert.equal((await c.call(method, url)).status, 401);
    assert.equal((await c.call(method, url, { cookie: eve })).status, 403);
  }
  const one = await agent(c, 'Claude', cookie);
  for (const url of ['/api/agents', '/api/users', '/api/operations']) assert.notEqual((await c.call('GET', url, { headers: { authorization: `Bearer ${one.token}` } })).status, 200);
});

test('it speaks the protocol, and refuses what is not an agent', async (t) => {
  const c = await start(t);
  const one = await agent(c, 'Claude', await c.setup());
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  const without = await one.send(ping, { authorization: '' });
  assert.deepEqual([without.status, /^Bearer/.test(without.headers.get('www-authenticate'))], [401, true]);
  assert.equal((await one.send(ping, { authorization: `Bearer nucleus_${'a'.repeat(43)}` })).status, 401);
  assert.equal((await one.send(ping, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await one.send(ping, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await c.call('GET', '/mcp')).status, 405);
  const { result } = await one.ask('initialize', { protocolVersion: '2025-03-26' });
  assert.deepEqual([result.protocolVersion, result.serverInfo.name], ['2025-03-26', 'nucleus']);
  assert.match(result.instructions, /explicit yes/);
  assert.equal((await one.ask('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, '2025-06-18');
  const note = await one.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.deepEqual([note.status, note.body], [202, null]);
  assert.equal((await one.ask('resources/list')).error.code, -32601);
  assert.equal((await one.ask('tools/call', { name: 'format_disk' })).error.code, -32602);
  assert.equal((await one.send({ id: 1 })).body.error.code, -32600);
  assert.equal((await one.send(null)).status, 400);
  assert.deepEqual((await one.send([ping, { jsonrpc: '2.0', method: 'x' }, { ...ping, id: 2 }])).body.map((a) => a.id), [1, 2]);
  assert.equal((await one.send([])).status, 400);
});

test('what creates or deletes says that the person must agree, and accounts and tokens are out of reach', async (t) => {
  const c = await start(t);
  const { result: { tools } } = await (await agent(c, 'Claude', await c.setup())).ask('tools/list');
  const asks = tools.filter((x) => x.description.startsWith("NEEDS THE PERSON'S YES")).map((x) => x.name);
  assert.deepEqual(asks.sort(), ['connect_server', 'create_app', 'delete_app', 'remove_server', 'remove_unused']);
  for (const x of tools) {
    assert.equal(x.inputSchema.type, 'object');
    assert.ok(x.description.length > 20, x.name);
    assert.ok(!/user|account|token|password|notification/.test(x.name), x.name);
    if (asks.includes(x.name)) assert.deepEqual([x.annotations.readOnlyHint, x.annotations.destructiveHint], [false, true]);
  }
});

test('no name leads to another address, such as the accounts', async (t) => {
  const c = await withServer(t);
  const one = await agent(c);
  for (const app of ['docker:..:users', 'docker:..:agents', 'docker:.:users', 'docker:..:..', 'docker:%2e%2e:users', 'docker:../..:api', 'oci:..:users', 'docker:x:../../users', 'docker:x:a?b#c', 'docker:\\..:users']) {
    for (const tool of ['app_details', 'app_logs', 'list_backups', 'app_versions']) {
      const said = await one.use(tool, { app });
      assert.ok(said.error, `${tool} ${app}`);
      assert.ok(!/twoFactor|lastUsed|activity/.test(JSON.stringify(said)), `${tool} ${app}`);
    }
  }
  for (const [tool, args] of [['system_details', { system: '..' }], ['operation', { id: '../users' }], ['operation', { id: '..' }], ['list_unused', { host: '..' }], ['list_importable', { server: '..' }], ['remove_server', { server: 'docker:..', confirm: 'docker:..' }], ['cancel_queued_update', { id: '..' }]]) assert.ok((await one.use(tool, args)).error, tool);
});

test('a token that is removed stops at once, also in the middle of a request', async (t) => {
  const c = await withServer(t);
  const one = await agent(c);
  let open;
  const gate = new Promise((done) => { open = done; });
  c.answers.tags = async () => { await gate; return { tags: ['1'] }; };
  const use = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  const answer = one.send([use(1, 'app_versions', { app: 'oci:pve1:9901' }), use(2, 'power_app', { app: 'oci:pve1:9901', action: 'stop' })]);
  await new Promise((done) => setTimeout(done, 300));
  await c.api('DELETE', `/api/agents/${one.id}`);
  open();
  assert.equal((await answer).status, 401);
  assert.ok(!c.pve.seen.some((s) => s.method === 'POST'));
  // Also between what one tool reads and what it changes.
  const two = await agent(c, 'Codex');
  let go;
  const held = new Promise((done) => { go = done; });
  c.answers.variables = async () => { await held; return { revision: 'r', env: {}, image: [] }; };
  const late = two.use('set_variables', { app: 'oci:pve1:9901', set: { A: '1' } });
  await new Promise((done) => setTimeout(done, 300));
  await c.api('DELETE', `/api/agents/${two.id}`);
  go();
  assert.match((await late).error, /token was removed/);
  assert.ok(!c.got.some(([v]) => v === 'set-variables'));
});

test('the arguments are checked before anything is asked', () => {
  const schema = { type: 'object', properties: { app: { type: 'string' }, n: { type: 'integer', minimum: 1, maximum: 5 }, list: { type: 'array', items: { type: 'string' } }, way: { type: 'string', enum: ['a', 'b'] }, env: { type: 'object', additionalProperties: { type: 'string' } } }, required: ['app'], additionalProperties: false };
  assert.equal(misfit(schema, { app: 'x', n: 5, list: ['y'], way: 'a', env: { A: '1' } }), null);
  for (const [wrong, words] of [[{}, /app is missing/], [{ app: 1 }, /app must be of type string/], [{ app: 'x', n: 6 }, /between 1 and 5/], [{ app: 'x', n: 1.5 }, /integer/], [{ app: 'x', list: [1] }, /list\[0\]/],
    [{ app: 'x', way: 'c' }, /one of: a, b/], [{ app: 'x', env: { A: 1 } }, /A must be/], [{ app: 'x', constructor: 'y' }, /constructor is not known/], [[], /The arguments/]]) assert.match(misfit(schema, wrong), words);
});

test('an agent sees the apps and their details, without secrets', async (t) => {
  const c = await withServer(t);
  const one = await agent(c);
  const { apps, problems } = await one.use('list_apps');
  assert.deepEqual([apps[0].id, apps[0].name, apps[0].version, problems], ['oci:pve1:9901', 'lab', '1', []]);
  assert.equal((await one.use('app_details', { app: 'lab' })).id, 'oci:pve1:9901');
  c.answers.apps = () => ({ apps: [{ ...c.lab, health: { type: 'http', url: 'http://192.0.2.9/hunter22?key=hunter22' } }], only: null });
  await one.use('power_app', { app: 'lab', action: 'restart' }); // so that it is read again
  const seen = await one.use('app_details', { app: 'oci:pve1:9901' });
  assert.deepEqual(seen.health, { type: 'http', address: 'http://192.0.2.9' });
  const variables = await one.use('list_variables', { app: 'lab' });
  assert.deepEqual(variables, { variables: [{ name: 'A', from_image: false }] });
  assert.ok(!JSON.stringify([apps, seen, variables]).includes('hunter22'));
  assert.match((await one.use('app_details', { app: 'nothing' })).error, /no app called nothing/);
  assert.match((await one.use('app_details', { app: 'oci:pve9:9901' })).error, /no such server/);
  assert.match((await one.use('app_details', {})).error, /app is missing/);
  assert.equal((await one.use('list_servers')).servers[0].id, 'proxmox:pve1');
  assert.deepEqual((await one.use('app_versions', { app: 'lab' })).versions, ['2.0', '1.5', '1.0', '1']);
});

test('an update is the one that was reviewed, by the agent that reviewed it, once', async (t) => {
  const c = await withServer(t);
  const [one, two] = [await agent(c), await agent(c, 'Codex')];
  assert.match((await one.use('review_update', { app: 'lab' })).error, /Nothing newer/);
  const seen = await one.use('review_update', { app: 'lab', version: '2' });
  assert.deepEqual([seen.from, seen.to, seen.problems], ['1', '2', []]);
  assert.match((await two.use('update_app', { app: 'lab', review: seen.review })).error, /not valid any more/);
  const done = await one.use('update_app', { app: 'lab', review: seen.review });
  assert.match(done.operation, /^[a-z2-7]{10}$/);
  await new Promise((ok) => setTimeout(ok, 100));
  assert.deepEqual(c.got.find(([v]) => v === 'update')[1], ['9901', '2', DIGEST, done.operation]);
  assert.match((await one.use('update_app', { app: 'lab', review: seen.review })).error, /not valid any more/);
  const old = await one.use('review_update', { app: 'lab', version: '2' });
  c.lab.uid = 'u2'; // the number is of another container now
  await c.api('POST', '/api/servers/pve1/apps/9901/power', { action: 'reboot' });
  assert.match((await one.use('update_app', { app: 'lab', review: old.review })).error, /changed since the review/);
  c.answers.check = () => ({ vmid: 9901, tag: '3', digest: DIGEST, update: true, problems: [{ code: 'space', message: 'There is no room.' }] });
  const blocked = await one.use('review_update', { app: 'lab', version: '3' });
  assert.deepEqual([blocked.review, blocked.problems], [null, ['There is no room.']]);
});

test('going back, turning off and deleting keep the checks of the pages', async (t) => {
  const c = await withServer(t);
  const one = await agent(c);
  const volid = 'pbs:backup/ct/9901/2026-12-24T18:43:13Z';
  c.answers.backups = () => ({ backups: [{ volid, time: '2026-12-24T18:43:13Z', tag: '1', digest: DIGEST }] });
  assert.match((await one.use('review_rollback', { app: 'lab', backup: 'pbs:other' })).error, /no such backup/);
  const { review, warning } = await one.use('review_rollback', { app: 'lab', backup: volid });
  assert.match(warning, /is lost/);
  assert.match((await one.use('rollback_app', { app: 'lab', review, confirm: 'other' })).error, /Type the name/);
  const again = await one.use('review_rollback', { app: 'lab', backup: volid });
  const back = await one.use('rollback_app', { app: 'lab', review: again.review, confirm: 'lab' });
  assert.deepEqual(c.got.find(([v]) => v === 'rollback')[1], ['9901', volid, back.operation]);
  assert.match((await one.use('delete_app', { app: 'lab', confirm: 'lab' })).error, /Turn lab off/);
  c.lab.running = false;
  assert.match((await one.use('delete_app', { app: 'lab', confirm: 'yes' })).error, /Type the name/);
  const gone = await one.use('delete_app', { app: 'lab', confirm: 'lab' });
  assert.deepEqual(c.got.find(([v]) => v === 'delete'), ['delete', ['9901', gone.operation], { name: 'lab', uid: 'u1' }]);
});

test('a new app gets its digest, its number and its secrets, and the secrets are not told', async (t) => {
  const c = await withServer(t);
  const one = await agent(c);
  c.answers.inspect = () => ({ image: 'docker.io/x/new', tag: '1', digest: DIGEST });
  const wanted = { server: 'pve1', name: 'new', image: 'docker.io/x/new', version: '1', ip: '192.0.2.20/24', storage: 'hdd2', backup_storage: 'pbs', rootfs_gb: 2, memory_mb: 256, disks: [{ path: '/data', gb: 1 }], health: { type: 'running' }, variables: { TZ: 'UTC' }, generate: ['ADMIN_PASSWORD'] };
  assert.match((await one.use('create_app', wanted)).error, /which bridge: vmbr0, vmbr1/);
  assert.match((await one.use('create_app', { ...wanted, generate: ['TZ'] })).error, /given and generated/);
  const made = await one.use('create_app', { ...wanted, bridge: 'vmbr0' });
  assert.deepEqual([made.app, made.generated], ['oci:pve1:9902', ['ADMIN_PASSWORD']]);
  const [, args, spec] = c.got.find(([v]) => v === 'create');
  assert.deepEqual(args, ['9902', made.operation]);
  const { env, ...rest } = spec;
  assert.deepEqual(rest, { name: 'new', image: 'docker.io/x/new', tag: '1', digest: DIGEST, storage: 'hdd2', backup_storage: 'pbs', rootfs_gb: 2, memory_mb: 256, cores: 1, bridge: 'vmbr0', ip: '192.0.2.20/24', gateway: '192.0.2.1', mounts: [{ path: '/data', gb: 1 }], ephemeral: [], stateless: false, health: { type: 'running' } });
  assert.equal(env.TZ, 'UTC');
  assert.match(env.ADMIN_PASSWORD, /^[\w-]{32}$/);
  const changed = await one.use('set_variables', { app: 'lab', set: { B: '1' }, generate: ['KEY'], remove: ['A'] });
  const [, , change] = c.got.find(([v]) => v === 'set-variables');
  assert.deepEqual([change.revision, change.set.B, change.remove], ['r', '1', ['A']]);
  assert.match((await one.use('set_variables', { app: 'lab' })).error, /what to change/);
  const { text } = await c.api('GET', '/api/agents');
  for (const secret of [env.ADMIN_PASSWORD, change.set.KEY]) assert.ok(!(JSON.stringify([made, changed, c.logs]) + text).includes(secret));
});

test('a command goes to the host as data, and its output comes back', async (t) => {
  const c = await withServer(t);
  const one = await agent(c);
  c.answers.exec = () => ({ vmid: 9901, code: 3, output: 'no such file\n', cut: false });
  assert.deepEqual(await one.use('run_command', { app: 'lab', command: 'cat "/etc/x y"' }), { code: 3, output: 'no such file\n' });
  assert.deepEqual(c.got.find(([v]) => v === 'exec'), ['exec', ['9901'], { command: 'cat "/etc/x y"', timeout: 60 }]);
  for (const body of [{}, { command: ' ' }, { command: 5 }, { command: 'x', timeout: 0 }, { command: 'x', timeout: 301 }]) assert.equal((await c.api('POST', '/api/servers/pve1/apps/9901/execute', body)).status, 400);
});

test('every change is noted with the name of the agent', async (t) => {
  const c = await withServer(t);
  const one = await agent(c);
  c.logs.length = 0;
  await one.use('list_apps');
  await one.use('power_app', { app: 'lab', action: 'restart' });
  await one.use('power_app', { app: 'nothing', action: 'stop' });
  c.answers.exec = () => ({ vmid: 9901, code: 0, output: '', cut: false });
  await one.use('run_command', { app: 'lab', command: 'PASS=hunter22 login' });
  await one.use('run_command', { app: 'lab', command: 'cat /etc/hunter22' });
  const { activity: all } = (await c.api('GET', '/api/agents')).body;
  assert.deepEqual(all.slice(0, 2).map((a) => a.target), ['lab: cat', 'lab: a command']);
  assert.ok(!JSON.stringify([all, c.logs, c.store.read('agents')]).includes('hunter22'));
  const activity = all.slice(2);
  assert.deepEqual(activity.map(({ agent: who, tool, target, error }) => [who, tool, target, error]), [
    ['Claude', 'power_app', 'nothing stop', 'There is no app called nothing. Look at list_apps.'], ['Claude', 'power_app', 'lab restart', null]]);
  assert.deepEqual(c.logs.slice(0, 1).map((l) => [l.change, l.user, l.outcome]), [['POST /api/servers/:server/apps/:vmid/power', 'agent:Claude', 'ok']]);
});

test('an operation is waited for, also while it is in the queue', async () => {
  const tool = makeTools({ patience: 1 }).find((x) => x.name === 'operation');
  const op = { id: 'abcdefghij', kind: 'update', server: 'pve1', vmid: 9901, name: 'lab', tag: '2', created: 'c', step: 'cleanup', outcome: 'updated', detail: '', events: [{ n: 4, step: 'sync', text: 'Copied.' }] };
  let asked = 0;
  const ask = async (method, path) => {
    asked += 1;
    if (path === '/api/overview') return { queue: [{ ...op, state: 'waiting' }] };
    if (asked < 5) throw Object.assign(new Error('Not found'), { status: 409 });
    return op;
  };
  assert.equal((await tool.run({ id: op.id }, { ask })).step, 'waiting');
  const seen = await tool.run({ id: op.id, wait: 5 }, { ask });
  assert.deepEqual([seen.app, seen.outcome, seen.log], ['oci:pve1:9901', 'updated', ['4 [sync] Copied.']]);
});

test('an update that somebody already asked for is the one that is followed', async () => {
  const tools = new Map(makeTools().map((x) => [x.name, x]));
  const queue = [{ id: 'aaaaaaaaaa', server: 'pve1', vmid: 9901, tag: '3', state: 'running' }, { id: 'bbbbbbbbbb', server: 'pve1', vmid: 9901, tag: '3', state: 'waiting' }];
  const ask = async (method, path) => (path === '/api/queue' ? { queue, operations: ['bbbbbbbbbb'] } : path.includes('/check') ? { tag: '3', digest: DIGEST, update: true, problems: [] } : { uid: 'u', name: 'lab', digest: 'd', tag: '1' });
  const use = (name, args) => tools.get(name).run({ app: 'oci:pve1:9901', ...args }, { ask, agent: 'one' });
  const { review } = await use('review_update', { version: '3' });
  assert.deepEqual(await use('update_app', { review }), { operation: 'bbbbbbbbbb', state: 'waiting' });
});

// The tools of Docker, with the answers of docs/api.md.
function docker(answers) {
  const sent = [];
  const tools = new Map(makeTools().map((x) => [x.name, x]));
  const ask = async (method, path, body) => {
    sent.push([method, path, body]);
    const answer = answers[`${method} ${path.split('?')[0]}`];
    if (answer instanceof Error) throw answer;
    return answer ?? { ok: true };
  };
  return { sent, answers, use: (name, args) => tools.get(name).run(args, { ask, agent: 'one' }) };
}

test('a Docker update sends what the review said, and tells what is not saved', async () => {
  const review = {
    revision: 'b'.repeat(64), services: [{ container: 'radarr' }], helpers: [{ container: 'db' }], to: { tag: '2', digest: DIGEST }, saved: [{ source: '/opt/radarr', target: '/config', bytes: 2 ** 20 }],
    outside: [{ source: '/data/media', target: '/media', reason: 'large' }, { source: '/data/media', target: '/tv', reason: 'large' }], changed: ['/app/x'], problems: [],
  };
  const d = docker({ 'GET /api/docker/media/radarr': { name: 'radarr', tag: '1', update: { tag: '2' } }, 'GET /api/docker/media/radarr/review': review, 'POST /api/docker/media/radarr/update': { operation: 'x' } });
  const seen = await d.use('review_update', { app: 'docker:media:radarr' });
  assert.deepEqual([seen.saved, seen.not_saved.length, seen.files_lost, seen.stopped_meanwhile], [[{ source: '/opt/radarr', mb: 1 }], 2, ['/app/x'], ['db']]);
  assert.deepEqual(await d.use('update_app', { app: 'docker:media:radarr', review: seen.review }), { operation: 'x' });
  const { id, ...body } = d.sent.at(-1)[2];
  assert.match(id, /^[a-z2-7]{10}$/);
  assert.deepEqual(body, { tag: '2', digest: DIGEST, revision: review.revision, accept: { outside: ['/data/media'], changed: ['/app/x'] } });
  for (const [tool, more] of [['delete_app', { confirm: 'radarr' }], ['run_command', { command: 'true' }], ['set_variables', { set: { A: '1' } }], ['power_app', { action: 'cut' }]]) {
    await assert.rejects(d.use(tool, { app: 'docker:media:radarr', ...more }), (e) => e.status === 409 && /only for OCI/.test(e.message), tool);
  }
});

test('only what was seen as unused is removed, with the revision of that look', async () => {
  const images = [{ id: 'sha256:1', tags: ['x:1'], names: [], own: 5, keeps: [], revision: 'r1' }, { id: 'sha256:2', tags: [], names: [], own: 5, keeps: [], revision: null }];
  const d = docker({ 'GET /api/docker/hosts/media/unused': { at: 'now', place: 'key', images, volumes: [{ name: 'old', bytes: 1, files: 1, newest: 5, inside: [], revision: 'r3' }] } });
  const look = async () => (await d.use('list_unused', { host: 'media' })).look;
  await d.use('remove_unused', { host: 'media', look: await look(), images: ['sha256:1'] });
  assert.deepEqual(d.sent.at(-1), ['POST', '/api/docker/hosts/media/unused/remove', { kind: 'images', items: [{ id: 'sha256:1', revision: 'r1' }], place: 'key' }]);
  await d.use('remove_unused', { host: 'media', look: await look(), volume: 'old' });
  assert.deepEqual(d.sent.at(-1)[2], { kind: 'volumes', items: [{ name: 'old', revision: 'r3' }], place: 'key' });
  for (const more of [{ images: ['sha256:2'] }, { images: ['sha256:9'] }, { volume: 'other' }, {}, { images: ['sha256:1'], volume: 'old' }]) {
    const seen = await look();
    const before = d.sent.length;
    await assert.rejects(d.use('remove_unused', { host: 'media', look: seen, ...more }));
    assert.equal(d.sent.length, before);
  }
  const other = await look();
  await assert.rejects(d.use('remove_unused', { host: 'edge', look: other, images: ['sha256:1'] }), /not valid any more/);
});

test('a server is added with the identity that was looked at, and the look lasts until the command is run', async () => {
  const d = docker({ 'POST /api/docker/hosts/probe': { hostKey: 'SHA256:x', name: 'edge', publicKey: 'ssh-ed25519 A', command: 'sudo ...' }, 'POST /api/docker/hosts': Object.assign(new Error('The host no longer accepts the console\'s key.'), { status: 503 }) });
  const seen = await d.use('look_at_new_server', { kind: 'docker', address: '192.0.2.7' });
  assert.deepEqual([seen.identity, seen.command, seen.suggested_name], ['SHA256:x', 'sudo ...', 'edge']);
  await assert.rejects(d.use('connect_server', { look: seen.look }), /how to call/);
  await assert.rejects(d.use('connect_server', { look: seen.look, name: 'edge' }), /no longer accepts/);
  d.answers['POST /api/docker/hosts'] = { name: 'edge' };
  assert.deepEqual(await d.use('connect_server', { look: seen.look, name: 'edge' }), { name: 'edge' });
  assert.deepEqual(d.sent.at(-1)[2], { address: '192.0.2.7', port: 22, hostKey: 'SHA256:x', publicKey: 'ssh-ed25519 A', name: 'edge' });
  const taken = await d.use('look_at_new_server', { kind: 'docker', address: '192.0.2.7' });
  d.answers['POST /api/docker/hosts'] = Object.assign(new Error('That machine is already here.'), { status: 409 });
  await assert.rejects(d.use('connect_server', { look: taken.look, name: 'edge' }), /already here/);
  await assert.rejects(d.use('connect_server', { look: taken.look, name: 'edge' }), /not valid any more/);
  await assert.rejects(d.use('remove_server', { server: 'docker:edge', confirm: 'edge' }), /Repeat docker:edge/);
  await d.use('remove_server', { server: 'docker:edge', confirm: 'docker:edge' });
  assert.deepEqual(d.sent.at(-1).slice(0, 2), ['DELETE', '/api/docker/hosts/edge']);
});
