import test from 'node:test';
import assert from 'node:assert/strict';
import { makeVersions, newer, sorted } from '../versions.js';
import { Problem } from '../errors.js';
import { makeStore } from '../store.js';
import { folder } from './helper.js';

const HOUR = 3600e3;
const START = Date.parse('2026-12-23T22:00:00Z');

test('newest tag keeps the shape', () => {
  const table = [
    ['0.21.1', ['0.21.2', '0.21.10', '0.22.0-rc1', 'latest', '0.21'], '0.21.10'],
    ['0.21.10', ['0.21.2', '0.21.10', '0.21.9'], null],
    ['1.34.3-alpine', ['1.35.0', '1.34.4-alpine', '1.36.0-alpine3.20', '1.34.2-alpine'], '1.34.4-alpine'],
    ['2026.07.2', ['nightly', '2026.10.1', '2026.07.1', '2026.08.0'], '2026.10.1'],
    ['2026.07.2', ['2026.8.1', '2026.07.10'], '2026.07.10'],
    ['2026.7.2', ['2026.08.1', '2026.8.1', '2026.10.1'], '2026.10.1'],
    ['2026.10.1', ['2027.01.0'], '2027.01.0'],
    ['v2.9', ['v2.10-rc1', 'v2.10', '2.11'], 'v2.10'],
    ['2.9', ['v2.10'], null],
    ['1.2.3', ['20261201', '20261201.1.1', '1.2.20261201', '1.2.4'], '1.2.4'],
    ['17', ['20261201', '18', '18.1'], '18'],
    ['20261101', ['20261201', '20261115'], '20261201'],
    ['1.0.90071992547409930', ['1.0.90071992547409931', '1.0.90071992547409929'], '1.0.90071992547409931'],
    ['latest', ['1.2.3', 'stable'], null],
    ['stable', ['stable', '9'], null],
    [null, ['1.2.3'], null],
    ['1.2.3', [], null],
  ];
  for (const [installed, tags, best] of table) assert.equal(newer(installed, tags), best, `${installed} with ${tags}`);
});

test('the picker shows the newest first and the words at the end', () => {
  const tags = ['latest', '1.2', 'v1.10.0', '1.9.3-alpine', '1.9.3', '1.10.0', 'edge', '1.9.3-debian', '1.2.0'];
  assert.deepEqual(sorted(tags), ['v1.10.0', '1.10.0', '1.9.3', '1.9.3-alpine', '1.9.3-debian', '1.2.0', '1.2', 'edge', 'latest']);
  assert.equal(tags[0], 'latest');
});

test('20,000 tags are sorted quickly', () => {
  const many = Array.from({ length: 20000 }, (_, i) => (i % 5 ? `1.${i % 100}.${i}` : `sha-${i}`));
  const before = performance.now();
  assert.equal(sorted(many).length, 20000);
  assert.ok(performance.now() - before < 1000);
});

// A host program that answers from a table, and a clock the test can move.
function setup(t, tags, digests = {}) {
  const clock = { now: START };
  const asked = [];
  const host = { tags, digests, installed: {}, running: 0, most: 0 };
  const ask = async (verb, args) => {
    asked.push([verb, ...args].join(' '));
    host.most = Math.max(host.most, ++host.running);
    await new Promise((done) => setTimeout(done, 2));
    host.running--;
    if (verb === 'tags') {
      if (!host.tags[args[0]]) throw new Problem(409, 'The registry says: too many requests.');
      return { tags: host.tags[args[0]] };
    }
    const [vmid, tag] = args;
    if (!host.digests[tag]) throw new Problem(409, `There is no ${tag}.`);
    return { vmid, tag, digest: host.digests[tag], update: host.digests[tag] !== host.installed[vmid], problems: [] };
  };
  const store = makeStore(folder(t));
  const make = () => makeVersions({ ask, store, now: () => clock.now });
  return { versions: make(), make, asked, clock, host };
}
const app = (vmid, tag, image = 'a') => ({ vmid, image, tag, digest: `sha256:${tag}` });

test('asks the tags once per image and resolves only the chosen one', async (t) => {
  const { versions, asked, make } = setup(t, { a: ['1.0', '1.1', '1.2'] }, { 1.2: 'sha256:new' });
  const apps = [app(101, '1.0'), app(102, '1.1'), app(103, '1.2')];
  assert.deepEqual(await versions.check(apps), apps.map(({ vmid }) => ({ vmid, error: null })));
  assert.deepEqual(asked.sort(), ['check 101 1.2', 'check 102 1.2', 'tags a']);
  const found = { update: { tag: '1.2', digest: 'sha256:new' }, checkedAt: '2026-12-23T22:00:00.000Z', checkError: null };
  assert.deepEqual(versions.get(101, apps[0]), found);
  assert.equal(versions.get(103, apps[2]).update, null);
  assert.deepEqual(make().get(101, apps[0]), found, 'it survives a restart');
});

test('a tag without numbers is compared by digest', async (t) => {
  const { versions, asked, host } = setup(t, {}, { latest: 'sha256:other' });
  const one = app(101, 'latest');
  await versions.check([one]);
  assert.deepEqual(asked, ['check 101 latest']);
  assert.deepEqual(versions.get(101, one).update, { tag: 'latest', digest: 'sha256:other' });
  host.installed[101] = 'sha256:other';
  await versions.check([one]);
  assert.equal(versions.get(101, one).update, null);
});

test('a registry limit keeps the last answer and its date', async (t) => {
  const { versions, host, clock } = setup(t, { a: ['1.1'] }, { 1.1: 'sha256:new' });
  const one = app(101, '1.0');
  await versions.check([one]);
  host.tags = {};
  clock.now += HOUR;
  assert.deepEqual(await versions.check([one]), [{ vmid: 101, error: 'The registry says: too many requests.' }]);
  assert.deepEqual(versions.get(101, one), { update: { tag: '1.1', digest: 'sha256:new' }, checkedAt: '2026-12-23T22:00:00.000Z', checkError: 'The registry says: too many requests.' });
  host.tags = { a: ['1.1'] };
  await versions.check([one]);
  assert.deepEqual([versions.get(101, one).checkError, versions.get(101, one).checkedAt], [null, '2026-12-23T23:00:00.000Z']);
});

test('a check does not go on in another server', async (t) => {
  const store = makeStore(folder(t));
  for (const when of ['tags', 'check']) {
    const at = { place: 'one' };
    const asked = [];
    const versions = makeVersions({
      store, file: when, place: () => at.place, tags: async () => { if (when === 'tags') at.place = 'two'; return ['1.1']; },
      ask: async (verb, args) => { asked.push([verb, ...args].join(' ')); at.place = 'two'; return { update: true, digest: 'sha256:new' }; },
    });
    const apps = [app(101, '1.0'), app(102, '1.0'), app(103, '1.0')];
    for (const { error } of await versions.check(apps)) assert.match(error, /server was changed/);
    assert.ok(when === 'tags' ? asked.length === 0 : asked.length <= 2, asked.join());
    for (const one of apps) assert.deepEqual(versions.get(one.vmid, one), { update: null, checkedAt: null, checkError: null });
  }
});

test('nothing is asked for the apps that were waiting when the server changed', async (t) => {
  const at = { place: 'one' };
  const asked = [];
  const versions = makeVersions({
    store: makeStore(folder(t)), place: () => at.place, ask: async () => assert.fail('no app is checked'),
    tags: async (image) => { asked.push([image, at.place]); await null; at.place = 'two'; return ['1.1']; },
  });
  await versions.check(['a', 'b', 'c', 'd', 'e'].map((image, i) => app(101 + i, '1.0', image)));
  assert.deepEqual(asked, [['a', 'one'], ['b', 'one']]);
});

test('nothing is written if the server changes right after the answer', async (t) => {
  // The change falls at every step between the answer and the writing.
  for (let steps = 0; steps < 8; steps++) {
    const at = { place: 'one' };
    const store = makeStore(folder(t));
    const written = [];
    const versions = makeVersions({
      store: { ...store, read: (...a) => store.read(...a), write: (...a) => { written.push(at.place); store.write(...a); } },
      place: () => at.place, tags: async () => ['1.1'],
      ask: async () => {
        let wait = Promise.resolve();
        for (let i = 0; i < steps; i++) wait = wait.then(() => {});
        wait.then(() => { at.place = 'two'; });
        return { update: true, digest: 'sha256:new' };
      },
    });
    await versions.check([app(101, '1.0')]);
    assert.ok(!written.includes('two'), `after ${steps} steps`);
  }
});

test('one failure does not stop the others, and at most two run at a time', async (t) => {
  const { versions, host } = setup(t, { a: ['1.1'], c: ['1.1'], d: ['1.1'], e: ['1.1'] }, { 1.1: 'sha256:new' });
  const apps = ['a', 'b', 'c', 'd', 'e'].map((image, i) => app(101 + i, '1.0', image));
  const answers = await versions.check(apps);
  assert.deepEqual(answers.filter((x) => x.error).map((x) => x.vmid), [102]);
  assert.deepEqual(answers.map((x) => x.vmid), [101, 102, 103, 104, 105]);
  assert.equal(versions.get(105, apps[4]).update.tag, '1.1');
  assert.deepEqual(versions.get(102, apps[1]), { update: null, checkedAt: null, checkError: 'The registry says: too many requests.' });
  assert.equal(host.most, 2);
});

test('an answer about another installed version does not count', async (t) => {
  const { versions, host } = setup(t, { a: ['1.1'] }, { 1.1: 'sha256:1.1' });
  const before = app(101, '1.0');
  const after = app(101, '1.1');
  const nothing = { update: null, checkedAt: null, checkError: null };
  await versions.check([before]);
  assert.deepEqual(versions.get(101, after), nothing);
  assert.deepEqual(versions.get(101, { ...before, image: 'b' }), nothing);
  assert.deepEqual(versions.due([before, after]), [after]);
  host.tags = {};
  await versions.check([after]);
  assert.deepEqual([versions.get(101, after).update, versions.get(101, after).checkedAt], [null, null], 'a failure does not bring it back');
});

test('only what was not tried lately is due, failures included', async (t) => {
  const { versions, clock } = setup(t, { a: ['1.0'] });
  const works = app(101, '1.0');
  const fails = app(102, '1.0', 'b');
  const fresh = app(103, '1.0');
  const unlisted = { vmid: 104, image: null, tag: null, digest: null };
  await versions.check([works, fails]);
  clock.now += 12 * HOUR - 1;
  assert.deepEqual(versions.due([works, fails, fresh, unlisted]), [fresh]);
  clock.now += 1;
  assert.deepEqual(versions.due([works, fails]), [works, fails]);
});

test('a forgotten app leaves nothing behind', async (t) => {
  const { versions } = setup(t, { a: ['1.0'] });
  const one = app(101, '1.0');
  await versions.check([one]);
  versions.forget(101);
  assert.equal(versions.get(101, one).checkedAt, null);
  assert.deepEqual(versions.due([one]), [one]);
});

test('a store that cannot be written is told for each app, not thrown', async () => {
  const store = { read: () => ({}), write: () => { throw new Error('The disk is full.'); } };
  const versions = makeVersions({ ask: async () => ({ tags: [] }), store });
  assert.deepEqual(await versions.check([app(101, '1.0'), app(102, '1.0')]), [101, 102].map((vmid) => ({ vmid, error: 'The disk is full.' })));
});
