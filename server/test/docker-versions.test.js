import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDockerApps } from '../docker/apps.js';
import { makeProbe } from '../docker/probe.js';
import { Problem } from '../errors.js';
import { makeStore } from '../store.js';
import { makeVersions, newerMinor, withinMajor } from '../versions.js';
import { folder } from './helper.js';

const sha = (c) => `sha256:${c.repeat(64)}`;
const id = (n) => String(n).repeat(64).slice(0, 64);
const NOTHING = { update: null, checkedAt: null, checkError: null };

test('a major version is neither offered nor in the menu', () => {
  const table = [
    ['1.2.3', ['1.2.4', '2.0.0', '1.10.0-rc1', 'latest'], '1.2.4', ['1.2.4', '1.2.3']],
    ['1.2.3', ['2.0.0'], null, ['1.2.3']],
    ['2026.11.0', ['2026.12.0', '2027.01.0'], '2027.01.0', ['2027.01.0', '2026.12.0', '2026.11.0']],
    ['17', ['18', '17.1'], null, ['17']],
    ['3-alpine', ['4-alpine', '3', '3-alpine'], null, ['3-alpine']],
    ['latest', ['1.2.3', 'latest', 'edge'], null, ['latest']],
    [null, ['1.2.3'], null, []],
  ];
  for (const [installed, tags, best, menu] of table) {
    assert.equal(newerMinor(installed, tags), best, `${installed} with ${tags}`);
    assert.deepEqual(withinMajor(installed, tags), menu, `menu of ${installed}`);
  }
});

// Two hosts with a Docker in memory, a registry and a clock that the test moves.
function setup(t) {
  const clock = { now: Date.parse('2026-12-25T15:00:00Z') };
  const asked = [];
  const registry = { tags: { 'docker.io/a/web': ['1.2.3', '1.2.4', '2.0.0'] }, digests: { 'docker.io/a/web:1.2.4': sha('4'), 'docker.io/a/app:latest': sha('b') } };
  const container = (n, name, Image) => ({ Id: id(n), Names: [`/${name}`], Image, ImageID: `sha256:${id(n)}`, State: 'running', Status: 'Up', Labels: {}, Ports: [] });
  const images = { [id(1)]: [`a/web@${sha('1')}`], [id(2)]: [`a/app@${sha('9')}`, `a/app@${sha('a')}`], [id(3)]: [], [id(4)]: [`a/app@${sha('a')}`], [id(5)]: [`localhost/mine@${sha('5')}`] };
  const lists = {
    one: [container(1, 'web', 'a/web:1.2.3'), container(2, 'app', 'a/app'), container(3, 'local', 'mine:local'), container(4, 'held', `a/app@${sha('a')}`), container(5, 'home', 'localhost/mine:local')],
    two: [container(1, 'web', 'a/web:1.2.4')],
  };
  const link = (host) => ({ api: async (_method, path) => {
    if (path === '/containers/json') return lists[host];
    const image = /^\/images\/sha256%3A(\d+)\/json$/.exec(path);
    if (image) return { RepoDigests: images[image[1]], ...(image[1] === id(6) ? { Identity: { Build: [{ Ref: 'x' }] } } : { Identity: { Pull: [{ Repository: 'x' }] } }) };
    const ref = /^\/distribution\/(.+)\/json$/.exec(path)?.[1];
    if (!ref) throw Object.assign(new Problem(404, 'no'), { said: '' });
    asked.push(`${host} ${ref}`);
    if (registry.refuses) throw Object.assign(new Problem(502, 'Docker answered with an error (500).'), { said: registry.refuses });
    if (!registry.digests[ref]) throw Object.assign(new Problem(502, 'no'), { said: 'denied for https://user:key@r' });
    return { Descriptor: { digest: registry.digests[ref] } };
  } });
  const hosts = { names: () => Object.keys(lists), link };
  const versions = makeVersions({
    ask: async (verb, [image]) => { asked.push(`${verb} ${image}`); return { tags: registry.tags[image] }; },
    store: makeStore(folder(t)), now: () => clock.now, file: 'docker-versions', key: (a) => `${a.host}/${a.name}`, name: ({ host, name }) => ({ host, name }),
    pick: newerMinor, rebuilt: true, probe: makeProbe(hosts, { sleep: async (ms) => { asked.push(`wait ${ms}`); if (registry.back) registry.refuses = null; } }),
  });
  const apps = makeDockerApps({ hosts, versions, now: () => clock.now });
  const look = async () => { clock.now += 5000; return Object.fromEntries((await apps.overview()).docker.map((a) => [`${a.host}/${a.name}`, a])); };
  return { apps, versions, registry, asked, clock, lists, images, look };
}

test('each container keeps its own answer', async (t) => {
  const { apps, versions, asked, look } = setup(t);
  await look();
  assert.deepEqual(apps.checkable().map((a) => `${a.host}/${a.name}`), ['one/web', 'one/app', 'two/web']);
  assert.deepEqual(await versions.check(apps.checkable()), [{ host: 'one', name: 'web', error: null }, { host: 'one', name: 'app', error: null }, { host: 'two', name: 'web', error: null }]);
  const seen = await look();
  assert.deepEqual(seen['one/web'].update, { tag: '1.2.4', digest: sha('4') });
  assert.deepEqual(seen['one/app'].update, { tag: 'latest', digest: sha('b') });
  assert.deepEqual(seen['two/web'].update, { tag: '1.2.4', digest: sha('4') }, 'the same tag was built again');
  for (const name of ['one/local', 'one/held', 'one/home']) assert.deepEqual(Object.fromEntries(Object.keys(NOTHING).map((k) => [k, seen[name][k]])), NOTHING, name);
  assert.ok(!asked.some((a) => a.includes('local') || a.includes('@')));
});

test('what stops an update is kept with it, and a later review corrects it', async (t) => {
  const store = makeStore(folder(t));
  const app = { host: 'one', name: 'web', image: 'docker.io/a/web', tag: '1.2.3', digest: sha('1') };
  let answer = async () => [{ code: 'database', message: 'It uses a database.' }];
  const versions = makeVersions({
    ask: async () => ({ tags: ['1.2.4'] }), store, file: 'docker-versions', key: (a) => `${a.host}/${a.name}`, pick: newerMinor,
    probe: async () => ({ update: true, digest: sha('4') }), review: (...args) => answer(...args),
  });
  const update = () => versions.get('one/web', app).update;
  await versions.check([app]);
  assert.deepEqual(update(), { tag: '1.2.4', digest: sha('4'), blocked: [{ code: 'database', message: 'It uses a database.' }] });
  versions.reviewed('one/web', app, { tag: '1.2.4', digest: sha('5') }, []);
  versions.reviewed('one/web', { ...app, digest: sha('2') }, { tag: '1.2.4', digest: sha('4') }, []);
  versions.reviewed('one/ghost', app, { tag: '1.2.4', digest: sha('4') }, []);
  assert.equal(update().blocked.length, 1, 'a review of something else says nothing of it');
  versions.reviewed('one/web', app, { tag: '1.2.4', digest: sha('4') }, []);
  assert.deepEqual(update().blocked, []);
  let end;
  answer = () => new Promise((done) => { end = done; });
  const slow = versions.check([app]);
  while (!end) await new Promise((r) => setImmediate(r));
  versions.reviewed('one/web', app, { tag: '1.2.4', digest: sha('4') }, [{ code: 'space', message: 'No room.' }]);
  end([]);
  await slow;
  assert.equal(update().blocked[0].code, 'space', 'an earlier review does not undo a later one');
  answer = async () => { throw new Problem(503, 'no'); };
  assert.equal((await versions.check([app]))[0].error, null);
  assert.equal(update().blocked[0].code, 'space', 'a review that fails does not free it');
  const other = { ...app, name: 'new' };
  await versions.check([other]);
  assert.equal(versions.get('one/new', other).update.blocked, null, 'not known is not the same as free');
});

test('a host that is slow to review delays no other', async (t) => {
  const apps = ['slow', 'slow', 'slow', 'fast'].map((host, i) => ({ host, name: `a${i}`, image: 'docker.io/a/web', tag: '1.2.3', digest: sha('1') }));
  const ends = [];
  const versions = makeVersions({
    ask: async () => ({ tags: ['1.2.4'] }), store: makeStore(folder(t)), file: 'docker-versions', key: (a) => `${a.host}/${a.name}`, pick: newerMinor,
    probe: async () => ({ update: true, digest: sha('4') }), review: ({ host }) => (host === 'fast' ? Promise.resolve([]) : new Promise((done) => ends.push(done))),
  });
  const all = versions.check(apps);
  while (!versions.get('fast/a3', apps[3]).update?.blocked) await new Promise((r) => setImmediate(r));
  assert.equal(ends.length, 1, 'one at a time on the same host');
  assert.equal(versions.get('slow/a2', apps[2]).update.blocked, null);
  for (let i = 0; i < 3; i++) { ends[i]([]); while (i < 2 && ends.length < i + 2) await new Promise((r) => setImmediate(r)); }
  assert.equal((await all).length, 4);
});

test('any digest the image is known by counts as installed', async (t) => {
  const { apps, versions, registry, look } = setup(t);
  registry.digests['docker.io/a/app:latest'] = sha('a');
  await look();
  await versions.check(apps.checkable());
  assert.equal((await look())['one/app'].update, null);
});

test('a registry that refuses is not asked again for 6 hours, and its words are not shown', async (t) => {
  const { apps, versions, registry, asked, clock, look } = setup(t);
  registry.refuses = 'toomanyrequests: slow down';
  await look();
  await versions.check(apps.checkable());
  assert.match((await look())['one/app'].checkError, /^The registry is busy.*Nothing was changed/);
  assert.deepEqual(asked.filter((a) => a.startsWith('wait')).slice(0, 2).length, 2);
  assert.deepEqual(versions.due(apps.checkable()), []);
  clock.now += 6 * 3600e3;
  assert.equal(versions.due(apps.checkable()).length, 3);
  registry.refuses = null;
  delete registry.digests['docker.io/a/app:latest'];
  await versions.check(apps.checkable());
  assert.equal((await look())['one/app'].checkError, 'The registry does not give docker.io/a/app:latest.');
});

test('a registry that is busy for a moment is asked again, without a person', async (t) => {
  const { apps, versions, registry, asked, look } = setup(t);
  Object.assign(registry, { refuses: 'toomanyrequests: slow down', back: true });
  await look();
  await versions.check(apps.checkable());
  assert.deepEqual((await look())['one/app'].checkError, null);
  assert.ok(asked.includes('wait 3000') && !asked.includes('wait 9000'));
});

test('an image that was built on the host has no versions to look for, though it has a digest', async (t) => {
  const { apps, versions, asked, lists, images, look } = setup(t);
  images[id(6)] = [`panel-web@${sha('6')}`];
  lists.two.push({ ...lists.two[0], Id: id(6), ImageID: `sha256:${id(6)}`, Names: ['/panel'], Image: 'panel-web' });
  const seen = await look();
  assert.deepEqual([seen['two/panel'].built, seen['two/web'].built], [true, false]);
  assert.ok(!apps.checkable().some((a) => a.name === 'panel'));
  await versions.check(apps.checkable());
  assert.ok(!asked.some((a) => a.includes('panel')));
  assert.equal((await look())['two/panel'].checkError, null);
});
