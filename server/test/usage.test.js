import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { group, makePortainer, makeUsage, memoryOf } from '../usage.js';
import { certificateOf } from '../pve.js';
import { certificate } from './fakes.js';
import { folder } from './helper.js';

const KEY = 'ptr_verysecretkey';
const id = (n) => String(n).padStart(64, 'a');
const stats = (usage, inactive) => ({ memory_stats: { usage, stats: { inactive_file: inactive } } });
const container = (n, name, project) => ({ Id: id(n), Names: [`/${name}`], Labels: project ? { 'com.docker.compose.project': project } : {} });

// Portainer with the answers of a table: a value, a {status}, or 'hang' for no answer at all.
async function fakePortainer(t, answers, { delay = 0, name } = {}) {
  const seen = [];
  const state = { running: 0, most: 0 };
  const server = https.createServer(certificate(folder(t), name), async (req, res) => {
    seen.push({ method: req.method, url: req.url, key: req.headers['x-api-key'] });
    const answer = answers[req.url];
    if (answer === 'hang') return;
    state.most = Math.max(state.most, ++state.running);
    await new Promise((done) => setTimeout(done, delay));
    state.running--;
    res.statusCode = answer === undefined ? 404 : answer.status || 200;
    res.end(typeof answer === 'string' ? answer : JSON.stringify(answer?.status ? { message: `no ${KEY}` } : answer ?? null));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const close = () => new Promise((done) => { server.close(done); server.closeAllConnections(); });
  t.after(close);
  const url = `https://127.0.0.1:${server.address().port}`;
  const { fingerprint } = await certificateOf(url);
  return { url, fingerprint, seen, state, answers, close };
}
const LIST = (endpoint) => `/api/endpoints/${endpoint}/docker/containers/json`;
const STATS = (endpoint, n) => `/api/endpoints/${endpoint}/docker/containers/${id(n)}/stats?stream=false&one-shot=true`;

test('matches docker stats', () => {
  assert.equal(memoryOf(stats(1000, 300)), 700);
  assert.equal(memoryOf({ memory_stats: { usage: 1000, stats: { total_inactive_file: 400, inactive_file: 100 } } }), 600);
  assert.equal(memoryOf(stats(1000, 1000)), 1000);
  assert.equal(memoryOf(stats(1000, 2000)), 1000);
  assert.equal(memoryOf({ memory_stats: { usage: 1000 } }), 1000);
  assert.equal(memoryOf(stats(0, 0)), 0);
  for (const nothing of [{ memory_stats: {} }, {}, null]) assert.equal(memoryOf(nothing), null);
});

test('reads the containers of every Docker environment, and never sends anything but GET', async (t) => {
  const fake = await fakePortainer(t, {
    '/api/endpoints': [{ Id: 1, Name: 'services', Type: 1 }, { Id: 2, Name: 'media', Type: 2 }, { Id: 3, Name: 'cluster', Type: 5 }],
    [LIST(1)]: [container(1, 'librenms_db', 'librenms'), container(2, 'portainer')],
    [LIST(2)]: [container(3, 'jellyfin')],
    [STATS(1, 1)]: stats(1000, 300), [STATS(1, 2)]: { status: 500 }, [STATS(2, 3)]: stats(50, 0),
  });
  const client = makePortainer({ ...fake, token: KEY });
  assert.deepEqual(Object.keys(client), ['containers']);
  assert.deepEqual(await client.containers(), [
    { endpoint: 'services', error: null, ids: [container(1).Id, container(2).Id], containers: [{ name: 'librenms_db', project: 'librenms', memory: 700 }, { name: 'portainer', project: null, memory: null }] },
    { endpoint: 'media', error: null, ids: [container(3).Id], containers: [{ name: 'jellyfin', project: null, memory: 50 }] },
  ]);
  assert.equal(fake.seen.length, 6);
  assert.ok(fake.seen.every((r) => r.method === 'GET' && r.key === KEY));
});

test('one environment down does not hide the other', async (t) => {
  const fake = await fakePortainer(t, {
    '/api/endpoints': [{ Id: 1, Name: 'services', Type: 2 }, { Id: 2, Name: 'media', Type: 2 }, { Id: 3, Name: 'odd', Type: 2 }],
    [LIST(1)]: { status: 502 }, [LIST(2)]: [container(3, 'jellyfin')], [STATS(2, 3)]: stats(50, 0), [LIST(3)]: `<html>${KEY}`,
  });
  const [services, media, odd] = await makePortainer({ ...fake, token: KEY }).containers();
  assert.match(services.error, /502/);
  assert.match(odd.error, /could not be read/);
  assert.deepEqual([services.containers, odd.containers, media.containers.length], [[], [], 1]);
  assert.ok(!JSON.stringify([services, odd]).includes(KEY));
});

test('an identifier that is not one never becomes part of a path', async (t) => {
  const fake = await fakePortainer(t, {
    '/api/endpoints': [{ Id: '1/../../users', Name: 'bad', Type: 1 }, { Id: 2, Name: 'media', Type: 1 }],
    [LIST(2)]: [{ Id: '../../../users', Names: ['/x'] }],
  });
  const [bad, media] = await makePortainer({ ...fake, token: KEY }).containers();
  assert.ok(bad.error);
  assert.equal(media.containers[0].memory, null);
  assert.deepEqual(fake.seen.map((r) => r.url).sort(), ['/api/endpoints', LIST(2)]);
});

test('a changed certificate is refused before the key is sent', async (t) => {
  const fake = await fakePortainer(t, { '/api/endpoints': [] });
  const other = await fakePortainer(t, {}, { name: 'b' });
  const client = makePortainer({ url: fake.url, token: KEY, fingerprint: other.fingerprint });
  await assert.rejects(client.containers(), (e) => /Portainer shows a different certificate/.test(e.message) && !/Proxmox/.test(e.message));
  assert.equal(fake.seen.length, 0);
});

test('at most six requests at once', async (t) => {
  const answers = { '/api/endpoints': [{ Id: 1, Name: 'media', Type: 1 }], [LIST(1)]: Array.from({ length: 20 }, (_, n) => container(n, `c${n}`)) };
  for (let n = 0; n < 20; n++) answers[STATS(1, n)] = stats(n + 1, 0);
  const fake = await fakePortainer(t, answers, { delay: 10 });
  const [media] = await makePortainer({ ...fake, token: KEY }).containers();
  assert.deepEqual(media.containers.map((c) => c.memory), Array.from({ length: 20 }, (_, n) => n + 1));
  assert.equal(fake.state.most, 6);
});

test('a container that does not answer in time is unknown', async (t) => {
  const fake = await fakePortainer(t, { '/api/endpoints': [{ Id: 1, Name: 'media', Type: 1 }], [LIST(1)]: [container(1, 'stuck')], [STATS(1, 1)]: 'hang' });
  const [media] = await makePortainer({ ...fake, token: KEY, timeout: 300 }).containers();
  assert.deepEqual(media, { endpoint: 'media', error: null, ids: [container(1).Id], containers: [{ name: 'stuck', project: null, memory: null }] });
});

test('errors say what to do and never carry the key', async (t) => {
  const fake = await fakePortainer(t, { '/api/endpoints': { status: 401 } });
  const client = makePortainer({ ...fake, token: KEY });
  await assert.rejects(client.containers(), (e) => /no longer accepts the console's key/.test(e.message) && !e.message.includes(KEY));
  await assert.rejects(makePortainer({ ...fake, token: `${KEY}\n` }).containers(), (e) => e.status === 503 && !e.message.includes(KEY));
  await fake.close();
  await assert.rejects(client.containers(), (e) => e.status === 503 && /^Portainer does not answer \(ECONNREFUSED\)/.test(e.message));
});

test('six containers of one compose project are one group', () => {
  const names = ['librenms', 'librenms_db', 'librenms_redis', 'librenms-syslogng-1', 'dispatcher', 'librenms-1'];
  const docker = [{ endpoint: 'services', error: null, containers: names.map((name, i) => ({ name, project: 'librenms', memory: i === 4 ? null : 10 * (i + 1) })) }];
  const { groups, sources } = group(docker, [], 'pve1');
  assert.deepEqual(groups, [{
    name: 'librenms', kind: 'docker', where: 'services', memory: 160, single: false,
    parts: [{ name: 'librenms-1', memory: 60 }, { name: 'syslogng-1', memory: 40 }, { name: 'redis', memory: 30 }, { name: 'db', memory: 20 }, { name: 'librenms', memory: 10 }, { name: 'dispatcher', memory: null }],
  }]);
  assert.deepEqual(sources, [{ name: 'pve1', error: null }, { name: 'services', error: null }]);
});

test('groups by environment, largest first and the unknown last', () => {
  const docker = [
    { endpoint: 'services', error: null, containers: [{ name: 'web-web-1', project: 'web', memory: 5 }, { name: 'web', project: null, memory: null }] },
    { endpoint: 'media', error: null, containers: [{ name: 'web-web-1', project: 'web', memory: 50 }] },
    { endpoint: 'old', error: 'It is off.', containers: [] },
  ];
  const { groups, sources } = group(docker, [{ name: 'beszel', memory: 9 }, { name: 'off', memory: null }], 'pve1');
  assert.deepEqual(groups.map((g) => [g.name, g.kind, g.where, g.memory, g.single]), [
    ['web', 'docker', 'media', 50, true], ['beszel', 'oci', 'pve1', 9, false], ['web', 'docker', 'services', 5, true],
    ['off', 'oci', 'pve1', null, false], ['web', 'docker', 'services', null, true],
  ]);
  assert.deepEqual(groups[1].parts, [{ name: 'beszel', memory: 9 }]);
  assert.deepEqual(sources[3], { name: 'old', error: 'It is off.' });
});

test('reads only when asked, and shares a recent answer', async (t) => {
  const fake = await fakePortainer(t, { '/api/endpoints': [] });
  let client = makePortainer({ ...fake, token: KEY });
  let now = 1000;
  const usage = makeUsage({ portainer: () => client, oci: () => [{ name: 'beszel', memory: 9 }], hostName: () => 'pve1', now: () => now });
  assert.equal(fake.seen.length, 0);
  const [one, two] = await Promise.all([usage.read(), usage.read()]);
  assert.deepEqual(one, two);
  now += 59999;
  await usage.read();
  assert.equal(fake.seen.length, 1);
  now += 1;
  await usage.read();
  assert.equal(fake.seen.length, 2);
  client = makePortainer({ ...fake, token: KEY });
  await usage.read();
  assert.equal(fake.seen.length, 3, 'another Portainer is not answered from the last one');
  client = null;
  assert.deepEqual(await usage.read(), { groups: [{ name: 'beszel', kind: 'oci', where: 'pve1', memory: 9, single: false, parts: [{ name: 'beszel', memory: 9 }] }], sources: [{ name: 'pve1', error: null }] });
});

test('without Portainer the OCI apps still come back, and it is tried again', async (t) => {
  const fake = await fakePortainer(t, { '/api/endpoints': { status: 401 } });
  const client = makePortainer({ ...fake, token: KEY });
  const usage = makeUsage({ portainer: () => client, oci: async () => [{ name: 'beszel', memory: 9 }], hostName: () => 'pve1' });
  const failed = await usage.read();
  assert.equal(failed.groups[0].name, 'beszel');
  assert.deepEqual(failed.sources, [{ name: 'pve1', error: null }, { name: 'Portainer', error: 'Portainer no longer accepts the console\'s key.' }]);
  fake.answers['/api/endpoints'] = [];
  assert.deepEqual((await usage.read()).sources, [{ name: 'pve1', error: null }]);
});

test('an unexpected error does not leak what it says', async () => {
  const usage = makeUsage({ portainer: () => ({ containers: async () => { throw new Error(`bad ${KEY}`); } }), oci: () => [], hostName: () => 'pve1' });
  const { sources } = await usage.read();
  assert.ok(sources[1].error && !sources[1].error.includes(KEY));
});

test('a host the console reads by itself is not counted again through Portainer', async (t) => {
  const fake = await fakePortainer(t, {
    '/api/endpoints': [{ Id: 1, Name: 'local', Type: 1 }, { Id: 2, Name: 'media', Type: 2 }, { Id: 3, Name: 'edge', Type: 2 }],
    [LIST(1)]: [container(1, 'web')], [STATS(1, 1)]: stats(10, 0), [LIST(2)]: { status: 502 }, [LIST(3)]: [container(9, 'dns')], [STATS(3, 9)]: stats(30, 0),
  });
  const client = makePortainer({ ...fake, token: KEY });
  const own = async () => [{ endpoint: 'services', error: null, ids: [container(1).Id], containers: [{ name: 'web', project: null, memory: 11 }] }, { endpoint: 'media', error: null, ids: [], containers: [] }];
  const { groups, sources } = await makeUsage({ portainer: () => client, own, oci: () => [], hostName: () => 'pve1' }).read();
  assert.deepEqual(groups.map((g) => [g.name, g.where, g.memory]), [['dns', 'edge', 30], ['web', 'services', 11]]);
  assert.deepEqual(sources, [{ name: 'pve1', error: null }, { name: 'services', error: null }, { name: 'media', error: null }, { name: 'edge', error: null }]);
});

test('Portainer is not asked for the figures of a host already read, nor waited for long', async (t) => {
  const fake = await fakePortainer(t, { '/api/endpoints': [{ Id: 1, Name: 'local', Type: 1 }], [LIST(1)]: [container(1, 'web')], [STATS(1, 1)]: stats(10, 0) });
  const own = async () => [{ endpoint: 'services', error: null, ids: [container(1).Id], containers: [{ name: 'web', project: null, memory: 11 }] }];
  const client = makePortainer({ ...fake, token: KEY });
  await makeUsage({ portainer: () => client, own, oci: () => [], hostName: () => 'pve1' }).read();
  assert.ok(!fake.seen.some((s) => s.url.includes('/stats')));
  fake.answers[LIST(1)] = 'hang';
  const from = Date.now();
  const { groups, sources } = await makeUsage({ portainer: () => client, own, oci: () => [], hostName: () => 'pve1', patience: 50 }).read();
  assert.ok(Date.now() - from < 1000);
  assert.equal(groups.length, 1);
  assert.match(sources.at(-1).error, /too long/);
});
