import test from 'node:test';
import assert from 'node:assert/strict';
import { fullImage, makeDockerApps, readLogs, secretsOf } from '../docker/apps.js';
import { makeConsole } from '../console.js';
import { Problem } from '../errors.js';
import { MACHINE, fakeDocker, linkedDocker } from './fake-docker.js';
import { PASSWORD, start } from './helper.js';

const later = (ms) => new Promise((done) => setTimeout(done, ms));
const id = (n) => String(n).repeat(64).slice(0, 64);
const DIGEST = `sha256:${'d'.repeat(64)}`;
const SECRET = 'abc123-secret';
const listed = (n, name, more = {}) => ({ Id: id(n), Names: [`/${name}`], Image: 'pihole/pihole:2026.12.0', ImageID: `sha256:${id(n)}`, State: 'running', Status: 'Up 3 days (healthy)', Labels: { 'com.docker.compose.project': 'dns', 'com.docker.compose.service': name }, Ports: [{ PublicPort: 80, PrivatePort: 80, Type: 'tcp', IP: '0.0.0.0' }, { PublicPort: 80, PrivatePort: 80, Type: 'tcp', IP: '::' }, { PublicPort: 53, PrivatePort: 53, Type: 'udp' }], ...more });
const inspected = (n, name, more = {}) => ({
  Id: id(n), Name: `/${name}`, State: { Running: true, StartedAt: '2026-12-24T19:00:00.5Z' }, Config: { Env: [`SECRET=${SECRET}`], Tty: false, StopTimeout: 1 },
  Mounts: [{ Type: 'volume', Name: 'data', Source: '/var/lib/docker/volumes/data/_data', Destination: '/data', RW: true }, { Type: 'bind', Source: '/etc/localtime', Destination: '/etc/localtime', RW: false }],
  NetworkSettings: { Networks: { dns_default: { IPAddress: '172.18.0.2' } } }, ...more,
});
const stats = (used, all) => ({ cpu_stats: { cpu_usage: { total_usage: used }, system_cpu_usage: all }, memory_stats: { usage: 1000, limit: 5000, stats: { inactive_file: 300 } } });
const frame = (stream, bytes) => { const head = Buffer.alloc(8); head[0] = stream; head.writeUInt32BE(bytes.length, 4); return Buffer.concat([head, bytes]); };

const answers = () => ({
  'GET /containers/json': [listed(1, 'pihole'), listed(2, 'old', { State: 'exited', Status: 'Exited (0) 2 days ago', Labels: {}, Ports: [], Image: 'redis' })],
  [`GET /images/sha256:${id(1)}/json`]: { RepoDigests: [`other/copy@sha256:${id(7)}`, `pihole/pihole@${DIGEST}`] },
  [`GET /images/sha256:${id(2)}/json`]: { RepoDigests: [] },
  'GET /containers/pihole/json': inspected(1, 'pihole'), 'GET /containers/old/json': inspected(2, 'old', { State: { Running: false, StartedAt: '2026-12-20T19:00:00Z' } }),
  [`GET /containers/${id(1)}/stats`]: stats(100, 1000), [`POST /containers/${id(1)}/restart`]: null,
});

// Links in memory, to move the clock and to make a host fail when the test wants.
function memory(hosts, options = {}) {
  const clock = { now: Date.parse('2026-12-24T20:00:00Z') };
  const seen = [];
  const link = (name) => ({ run: async () => {
    seen.push(`${name} looked at`);
    if (!hosts[name].machine) throw new Problem(503, 'The host does not answer.');
    return { code: 0, out: hosts[name].machine };
  }, api: async (method, path, { query } = {}) => {
    seen.push(`${name} ${method} ${decodeURIComponent(path)}`);
    let answer = hosts[name][`${method} ${decodeURIComponent(path)}`];
    if (typeof answer === 'function') answer = await answer(query);
    if (answer instanceof Error) throw answer;
    if (answer === undefined) throw new Problem(404, 'Docker answered: No such container');
    return answer;
  }, hasProgram: async () => {
    if (hosts[name].able instanceof Error) throw hosts[name].able;
    return Boolean(hosts[name].able);
  }, ask: async (verb, args) => {
    seen.push(`${name} ${verb} ${args.join(' ')}`);
    const answer = hosts[name][verb] ?? new Problem(502, 'The program on the Docker host gave an answer that could not be read.');
    if (answer instanceof Error) throw answer;
    return answer;
  } });
  const apps = makeDockerApps({ hosts: { names: () => Object.keys(hosts), link: (n) => { if (!hosts[n]) throw new Problem(404, 'There is no such Docker host.'); return link(n); } }, now: () => clock.now, patience: 60, me: 'console', ...options });
  return { apps, clock, seen, hosts };
}

test('the full name of an image', () => {
  const cases = {
    redis: ['docker.io/library/redis', 'latest', null], 'pihole/pihole:2026.12.0': ['docker.io/pihole/pihole', '2026.12.0', null], 'ghcr.io/a/b:v1': ['ghcr.io/a/b', 'v1', null],
    [`host:5000/a@${DIGEST}`]: ['host:5000/a', null, DIGEST], [`redis:7@${DIGEST}`]: ['docker.io/library/redis', '7', DIGEST], 'localhost/x': ['localhost/x', 'latest', null],
    'docker.io/library/redis:latest': ['docker.io/library/redis', 'latest', null], 'docker.io/redis': ['docker.io/library/redis', 'latest', null], 'index.docker.io/redis:7': ['docker.io/library/redis', '7', null], 'index.docker.io/a/b': ['docker.io/a/b', 'latest', null], [`sha256:${id(1)}`]: [null, null, null], '': [null, null, null],
  };
  for (const [ref, [image, tag, digest]] of Object.entries(cases)) assert.deepEqual(fullImage(ref), { image, tag, digest }, ref);
});

test('a container made after the last list is seen at once', async () => {
  const { apps, hosts } = memory({ services: answers() });
  assert.equal(apps.names('services'), null);
  await apps.overview();
  assert.deepEqual(apps.names('services'), ['pihole', 'old']);
  hosts.services['GET /containers/json'].push(listed(3, 'new'));
  hosts.services['GET /containers/new/json'] = inspected(3, 'new');
  assert.equal((await apps.one('services', 'new')).status, 'running');
  hosts.services['GET /containers/ghost/json'] = inspected(4, 'ghost');
  await assert.rejects(apps.one('services', 'ghost'), (e) => e.status === 503 && /changing right now/.test(e.message));
});

test('one picture of every container, running or not', async () => {
  const { apps, clock, hosts } = memory({ services: answers() });
  await apps.overview();
  await later(5);
  hosts.services[`GET /containers/${id(1)}/stats`] = stats(200, 2000);
  clock.now += 31000;
  await apps.overview();
  await later(5);
  const { docker, sources } = await apps.overview();
  assert.deepEqual(docker[1], {
    kind: 'docker', host: 'services', name: 'pihole', project: 'dns', service: 'pihole', status: 'running', health: 'healthy', image: 'docker.io/pihole/pihole', tag: '2026.12.0', digest: DIGEST,
    ports: [{ public: 80, private: 80 }], memory: { used: 700, total: 5000 }, cpu: 0.1, uptime: null, self: false, built: false, update: null, checkedAt: null, checkError: null, operation: null,
  });
  assert.deepEqual([docker[0].name, docker[0].status, docker[0].project, docker[0].digest, docker[0].memory.used, docker[0].health], ['old', 'stopped', null, null, null, null]);
  assert.deepEqual(sources, { services: { asOf: new Date(clock.now).toISOString(), error: null, late: false, machine: null, machineAt: null } });
});

test('the host itself is looked at twice a minute at most, and forgotten when it stops saying', async () => {
  const { apps, clock, seen, hosts } = memory({ services: { ...answers(), machine: MACHINE } });
  const picture = async () => { await apps.overview(); await later(5); return (await apps.overview()).sources.services.machine; };
  assert.equal((await picture()).memory.total, 8000 * 1024);
  clock.now += 10000;
  await picture();
  assert.equal(seen.filter((s) => s === 'services looked at').length, 1);
  const source = async () => (await apps.overview()).sources.services;
  const { asOf, machineAt } = await source();
  assert.equal(Date.parse(asOf) - Date.parse(machineAt), 10000, 'its figures have a time of their own');
  hosts.services.machine = null;
  clock.now += 31000;
  assert.equal(await picture(), null);
  assert.equal((await source()).machineAt, null);
});

test('a host taken out and added again with the same name begins from nothing', async () => {
  const { apps, hosts } = memory({ services: answers() });
  assert.equal((await apps.overview()).docker.length, 2);
  apps.forget('services');
  hosts.services['GET /containers/json'] = new Problem(503, 'The host does not answer.');
  const seen = await apps.overview();
  assert.deepEqual([seen.docker, seen.sources.services.asOf], [[], null]);
});

test('the detail adds folders, networks and time, and never a variable', async () => {
  const { apps } = memory({ services: answers() });
  const seen = await apps.one('services', 'pihole');
  assert.equal(seen.uptime, 3600);
  assert.deepEqual(seen.mounts, [{ type: 'volume', source: 'data', target: '/data', readOnly: false }, { type: 'bind', source: '/etc/localtime', target: '/etc/localtime', readOnly: true }]);
  assert.deepEqual(seen.networks, [{ name: 'dns_default', ip: '172.18.0.2' }]);
  assert.ok(!JSON.stringify([seen, await apps.overview()]).includes(SECRET));
  await assert.rejects(apps.one('services', 'none'), (e) => e.status === 404 && /no container none on services/.test(e.message));
  await assert.rejects(apps.one('other', 'pihole'), (e) => e.status === 404);
  for (const bad of ['../x', 'a/b', '', '-x']) await assert.rejects(apps.one('services', bad), (e) => e.status === 400);
});

test('the detail says how the container is now, not as in the last list', async () => {
  const { apps, clock, hosts } = memory({ services: answers() });
  await apps.overview();
  clock.now += 2000;
  hosts.services['GET /containers/pihole/json'] = inspected(1, 'pihole', { State: { Status: 'exited', Running: false, StartedAt: '2026-12-24T19:00:00Z', Health: { Status: 'unhealthy' } } });
  const seen = await apps.one('services', 'pihole');
  assert.deepEqual([seen.status, seen.health, seen.uptime, seen.asOf], ['stopped', 'unhealthy', null, new Date(clock.now).toISOString()]);
  assert.ok(seen.asOf > (await apps.overview()).sources.services.asOf);
});

test('a host that does not answer delays nobody and keeps its last picture', async () => {
  const { apps, clock, hosts } = memory({ services: answers(), media: answers() });
  const before = (await apps.overview()).sources.media.asOf;
  let free;
  hosts.media['GET /containers/json'] = () => new Promise((done) => { free = done; });
  clock.now += 10000;
  for (const most of [200, 40]) { // waited for once, and then not at all
    const from = Date.now();
    const { docker, sources } = await apps.overview();
    assert.ok(Date.now() - from < most);
    assert.deepEqual([sources.services.error, sources.media.asOf], [null, before]);
    assert.match(sources.media.error, /media is taking too long/);
    assert.equal(sources.media.late, true);
    assert.equal(docker.filter((a) => a.host === 'media').length, 2);
  }
  assert.equal(apps.state('media').connected, false);
  clock.now += 60000;
  assert.equal((await apps.overview()).sources.media.late, false, 'after a minute without an answer it is down');
  hosts.media['GET /containers/json'] = answers()['GET /containers/json'];
  free(answers()['GET /containers/json']);
  await later(5);
  assert.equal((await apps.overview()).sources.media.error, null);
});

test('a host that fails says why in our words', async () => {
  const { apps, hosts } = memory({ media: answers() });
  hosts.media['GET /containers/json'] = new Problem(503, 'Docker does not answer on the host.');
  assert.deepEqual((await apps.overview()).sources.media, { asOf: null, error: 'Docker does not answer on the host.', late: false, machine: null, machineAt: null });
  await assert.rejects(apps.one('media', 'pihole'), (e) => e.status === 503);
});

test('what Docker says of an error is only for who may switch', async (t) => {
  const said = `DB_PASSWORD=${SECRET}`;
  const bad = { status: 500, message: said };
  const { link } = await linkedDocker(t, { 'GET /containers/json': bad, 'GET /containers/pihole/json': inspected(1, 'pihole'), 'GET /containers/broken/json': bad, [`POST /containers/${id(1)}/start`]: { status: 500, message: 'port is already allocated' } }, { commands: () => 'no\n' });
  const apps = makeDockerApps({ hosts: { names: () => ['services'], link: () => link } });
  assert.ok(!JSON.stringify(await apps.overview()).includes(SECRET));
  await assert.rejects(apps.one('services', 'broken'), (e) => e.status === 502 && !e.message.includes(SECRET));
  await assert.rejects(apps.power('services', 'pihole', 'start'), /port is already allocated/);
});

test('power: only the three actions, and the next picture is read again', async () => {
  const { apps, seen } = memory({ services: answers() });
  await apps.overview();
  await apps.power('services', 'pihole', 'restart');
  assert.ok(seen.includes(`services POST /containers/${id(1)}/restart`));
  const reads = () => seen.filter((s) => s.endsWith('/containers/json')).length;
  const before = reads();
  await apps.overview();
  assert.equal(reads(), before + 1);
  for (const bad of ['kill', 'constructor', undefined]) await assert.rejects(apps.power('services', 'pihole', bad), (e) => e.status === 400);
});

test('the console does not switch itself, nor an app in the middle of an operation', async () => {
  const own = memory({ edge: answers() }, { me: id(1).slice(0, 12) });
  assert.deepEqual((await own.apps.overview()).docker.map((a) => a.self), [false, true]);
  await assert.rejects(own.apps.power('edge', 'pihole', 'stop'), (e) => e.status === 409 && /console itself/.test(e.message));
  const busy = memory({ services: answers() }, { operation: () => ({ id: 'abcdefghij', outcome: null }) });
  await assert.rejects(busy.apps.power('services', 'pihole', 'stop'), (e) => e.status === 409);
  assert.ok(![...own.seen, ...busy.seen].some((s) => s.includes('POST')));
});

test('a secret of several lines is covered line by line, and what is no secret is left', () => {
  assert.deepEqual(secretsOf(['PRIVATE_KEY=first line\nsecond\nx', 'TZ=Europe/Rome', 'DB_PASS=a=b=c', 'API_TOKEN=', 'NOTHING']), ['first line', 'second', 'a=b=c']);
  assert.deepEqual(secretsOf(undefined), []);
});

test('logs: both streams, whole characters, no colours', () => {
  const ene = Buffer.from('ñ');
  const data = Buffer.concat([
    frame(1, Buffer.concat([Buffer.from('2026-12-24T20:00:00.123456789Z a'), ene.subarray(0, 1)])), frame(2, Buffer.from('2026-12-24T20:00:01Z \x1b[31mbad\x1b[0m\n')),
    frame(1, Buffer.concat([ene.subarray(1), Buffer.from('o\r\n2026-12-24T20:00:02Z \nlast')])),
  ]);
  assert.deepEqual(readLogs(data, false), [
    { t: '2026-12-24T20:00:01Z', stream: 'stderr', text: 'bad' }, { t: '2026-12-24T20:00:00.123456789Z', stream: 'stdout', text: 'año' },
    { t: '2026-12-24T20:00:02Z', stream: 'stdout', text: '' }, { t: null, stream: 'stdout', text: 'last' },
  ]);
  assert.deepEqual(readLogs(Buffer.from('2026-12-24T20:00:00Z plain\r\n'), true), [{ t: '2026-12-24T20:00:00Z', stream: 'stdout', text: 'plain' }]);
  assert.deepEqual(readLogs(Buffer.alloc(0), false), []);
});

test('the program of the host switches a container, and Docker itself where it cannot run', async () => {
  const { apps, hosts, seen } = memory({ services: { ...answers(), able: true, power: { ok: true } } });
  const posts = () => seen.filter((s) => s.includes('POST')).length;
  await apps.power('services', 'pihole', 'restart');
  assert.deepEqual([seen.includes(`services power ${id(1)} restart`), posts()], [true, 0]);
  for (const status of [409, 502, 503]) {
    hosts.services.power = new Problem(status, 'pihole has an operation that did not finish.');
    await assert.rejects(apps.power('services', 'pihole', 'restart'), (e) => e.status === status);
  }
  hosts.services.power = {};
  await assert.rejects(apps.power('services', 'pihole', 'restart'), /did not say if it did it/);
  hosts.services.able = new Problem(503, 'The host did not say if an operation is running there. Try again.');
  await assert.rejects(apps.power('services', 'pihole', 'restart'), (e) => e.status === 503);
  assert.equal(posts(), 0, 'what is not clear is not tried another way');
  hosts.services.able = false;
  await apps.power('services', 'pihole', 'restart');
  assert.equal(posts(), 1);
});

// The console without a Proxmox server, over the real SSH link.
async function consoleWith(t) {
  const fake = await fakeDocker(t, { ...answers(), [`GET /containers/${id(1)}/logs`]: (url) => frame(1, Buffer.from(`${url.searchParams.get('tail') === '9' ? `it is ${SECRET}!` : url.searchParams.get('tail')}\n`)) }, { commands: (text) => (text.includes('find_spec') ? 'no\n' : text.includes('from=') ? 'from 192.0.2.6\n' : text.includes("'review'") ? `${JSON.stringify({ name: 'pihole', asked: text.split(' ').slice(-3).join(' '), problems: [] })}\n` : text.includes("'recover'") ? '{"operations": []}\n' : text.startsWith("'sh' '-c' 'set -eu") ? '' : '1\n') });
  const logs = [];
  let parts;
  const c = await start(t, { log: (l) => logs.push(l), extend: (app, given) => { parts = makeConsole(app, { ...given, tick: 20, docker: { hosts: { nameOf: async () => 'services' } } }); }, docker: () => parts.docker() });
  t.after(() => parts.close());
  const cookie = await c.setup();
  const api = (method, url, body) => c.call(method, url, { body, cookie });
  const add = async () => {
    const place = { address: '127.0.0.1', port: fake.ssh.port };
    const { body: offer } = await api('POST', '/api/docker/hosts/probe', place);
    fake.ssh.state.allowed = offer.publicKey;
    return api('POST', '/api/docker/hosts', { ...place, name: offer.name, hostKey: offer.hostKey, publicKey: offer.publicKey });
  };
  return { ...c, api, add, fake, cookie, logs };
}

test('Docker works without a Proxmox server', async (t) => {
  const c = await consoleWith(t);
  assert.equal((await c.api('GET', '/api/overview')).status, 503);
  const { body: made, text } = await c.add();
  assert.deepEqual([made.name, made.from, made.connected, made.error], ['services', '192.0.2.6', true, null]);
  assert.equal((await c.api('GET', '/api/state')).body.docker, 1);
  const { status, body } = await c.api('GET', '/api/overview');
  assert.deepEqual([status, body.apps, body.docker.length, body.sources.docker.services.error, body.queue], [200, [], 2, null, []]);
  const live = await fetch(`${c.base}/api/live`, { headers: { cookie: c.cookie } });
  let got = '';
  for await (const part of live.body) { got += Buffer.from(part); if (got.includes('event: overview') && got.includes('"pihole"')) break; }
  const usage = await c.api('GET', '/api/usage');
  assert.ok(usage.body.groups.some((g) => g.where === 'services'));
  assert.deepEqual((await c.api('GET', '/api/docker/services/pihole/logs?lines=7')).body, { lines: [{ t: null, stream: 'stdout', text: '7' }] });
  const said = async (more) => (await c.api('GET', `/api/docker/services/pihole/logs?lines=9${more}`)).body.lines[0].text;
  assert.deepEqual([await said(''), await said('&covered=1')], [`it is ${SECRET}!`, 'it is ***!']);
  for (const bad of ['0', '2001', 'x', '-1']) assert.equal((await c.api('GET', `/api/docker/services/pihole/logs?lines=${bad}`)).status, 400);
  assert.equal((await c.api('POST', '/api/docker/services/pihole/power', { action: 'restart' })).status, 200);
  assert.ok(!(text + JSON.stringify(c.logs)).includes('PRIVATE'));
  assert.deepEqual((await c.api('DELETE', '/api/docker/hosts/services')).body, { ok: true, command: null });
  assert.deepEqual((await c.api('GET', '/api/docker/hosts')).body, []);
});

test('the review asks the registry for the digest and the host for the rest', async (t) => {
  const c = await consoleWith(t);
  await c.add();
  c.fake.answers['GET /distribution/docker.io/pihole/pihole:2026.12.1/json'] = { Descriptor: { digest: DIGEST } };
  const { status, body } = await c.api('GET', '/api/docker/services/pihole/review?tag=2026.12.1');
  assert.deepEqual([status, body], [200, { host: 'services', name: 'pihole', asked: `'pihole' '2026.12.1' '${DIGEST}'`, problems: [] }]);
  assert.equal((await c.api('GET', '/api/docker/services/pihole/review?tag=9')).status, 502);
  for (const bad of ['', 'a%20b', '..%2Fx']) assert.equal((await c.api('GET', `/api/docker/services/pihole/review?tag=${bad}`)).status, 400);
  assert.equal((await c.api('GET', '/api/docker/services/old/review?tag=1')).status, 409, 'an image without a registry');
  assert.deepEqual((await c.api('POST', '/api/versions/check', { host: 'services', name: 'pihole' })).body.checked.map((x) => x.name), ['pihole']);
});

test('a viewer sees the containers, and neither logs nor hosts nor switches', async (t) => {
  const c = await consoleWith(t);
  await c.add();
  await c.api('POST', '/api/users', { name: 'eve', password: PASSWORD, role: 'viewer' });
  const cookie = await c.signIn('eve');
  const ask = async (method, url, body) => (await c.call(method, url, { cookie, body })).status;
  assert.equal(await ask('GET', '/api/docker/services/pihole'), 200);
  assert.deepEqual([await ask('GET', '/api/docker/services/pihole/logs'), await ask('GET', '/api/docker/hosts'), await ask('POST', '/api/docker/services/pihole/power', { action: 'stop' })], [403, 403, 403]);
});
