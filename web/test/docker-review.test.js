import test from 'node:test';
import assert from 'node:assert/strict';
import { NO_VERSIONS_MESSAGE, START, helperNames, loadInitial, mayStart, requestOf, reviewReducer } from '../src/lib/docker-review.js';
import { fmtWaitSeconds, newVersion, offlineTime, pageOfOp, placeOfOp } from '../src/lib/format.js';
import { matchRoute } from '../src/lib/router.js';

const review = (more = {}) => ({ to: { tag: '1.2.4', digest: 'sha256:x' }, revision: 'r', problems: [], outside: [], changed: [], ...more });
const run = (...events) => events.reduce(reviewReducer, START);
const web = { name: 'web', back: false };

test('it starts once it was reviewed and nothing stops it, and says what it accepts', () => {
  const seen = review({ outside: [{ source: '/a' }, { source: '/a' }], changed: ['/etc/x'] });
  const asked = { type: 'ask', turn: 1, target: '1.2.4' };
  assert.equal(mayStart(run(asked), web), false);
  const ready = run(asked, { type: 'answer', turn: 1, review: seen });
  assert.equal(mayStart(ready, web), true);
  assert.deepEqual(requestOf(ready, { ...web, id: 'i' }), { id: 'i', tag: '1.2.4', digest: 'sha256:x', revision: 'r', accept: { outside: ['/a'], changed: ['/etc/x'] } });
  assert.equal(mayStart(run(asked, { type: 'answer', turn: 1, review: review({ problems: [{ code: 'x' }] }) }), web), false);
});

test('another version starts from nothing, and a late answer is not taken for it', () => {
  const old = review({ changed: ['/x'] });
  const state = run({ type: 'ask', turn: 1, target: 'a' }, { type: 'answer', turn: 1, review: old }, { type: 'ask', turn: 2, target: 'b' });
  assert.deepEqual([state.review, state.target], [null, 'b']);
  assert.equal(reviewReducer(state, { type: 'answer', turn: 1, review: old }), state);
  assert.equal(reviewReducer(state, { type: 'fail', turn: 1, error: 'no' }), state);
});

test('going back asks for the name', () => {
  const state = run({ type: 'ask', turn: 1, target: 's' }, { type: 'answer', turn: 1, review: review({ to: { tag: '1.2.3', save: 's' } }) });
  const back = { name: 'web', back: true };
  assert.equal(mayStart(state, back), false);
  assert.equal(mayStart(reviewReducer(state, { type: 'type', text: 'Web' }), back), false);
  const typed = reviewReducer(state, { type: 'type', text: 'web' });
  assert.equal(mayStart(typed, back), true);
  assert.deepEqual(requestOf(typed, { ...back, id: 'i' }), { id: 'i', save: 's', confirm: 'web', revision: 'r', accept: { outside: [], changed: [] } });
});

test('how long the app was off, also when a version is undone', () => {
  const at = (s, step, kind = 'step') => ({ t: `2026-12-25T10:00:${String(s).padStart(2, '0')}Z`, step, kind });
  const docker = { app: { host: 'h', name: 'web' }, outcome: null };
  const events = [at(0, 'pulling'), at(10, 'stopping'), at(20, 'starting'), at(25, 'testing')];
  const now = Date.parse('2026-12-25T10:00:40Z');
  assert.deepEqual(offlineTime(docker, events.slice(0, 2), now), { offline: true, seconds: 30 });
  assert.deepEqual(offlineTime(docker, events, now), { offline: false, seconds: 15 });
  assert.deepEqual(offlineTime({ ...docker, outcome: 'rolled-back' }, [...events, at(30, 'undoing'), at(38, 'undo-restoring', 'end')], now), { offline: false, seconds: 23 });
  assert.deepEqual(offlineTime({ vmid: 1, outcome: null }, [at(1, 'check'), at(2, 'stop'), at(5, 'backup'), at(9, 'start'), at(12, 'health')], now), { offline: false, seconds: 7 });
  assert.deepEqual(offlineTime(docker, [], now), { offline: false, seconds: null });
});

test('where an operation happens, and its page', () => {
  assert.deepEqual([placeOfOp({ app: { host: 'h', name: 'web' } }), pageOfOp({ app: { host: 'h', name: 'web' } })], ['h / web', '/docker/h/web']);
  assert.deepEqual([placeOfOp({ app: { host: 'h', name: null } }), pageOfOp({ app: { host: 'h', name: null } })], ['h', null]);
  assert.deepEqual([placeOfOp({ server: 'pve1', vmid: 9 }), pageOfOp({ server: 'pve1', vmid: 9 })], ['pve1 · CT 9', '/servers/proxmox/pve1/apps/9']);
  assert.deepEqual([placeOfOp({ vmid: 9 }), pageOfOp({ vmid: 9 })], ['CT 9', null]);
  assert.deepEqual(matchRoute('/docker/h/a.b/review'), { page: 'docker-review', host: 'h', name: 'a.b' });
  assert.deepEqual([newVersion({ tag: 'latest', update: { tag: 'latest' } }), newVersion({ tag: '1', update: { tag: '2' } })], ['New build of latest', '2 available']);
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeHarness() {
  let state = START;
  let turn = 0;
  let tags = [];
  const asked = [];
  const dispatch = (event) => { state = reviewReducer(state, event); };
  const takeTurn = () => ++turn;
  const isCurrent = (mine) => mine === turn;
  const ask = async (wanted) => {
    asked.push(wanted);
    const mine = takeTurn();
    dispatch({ type: 'ask', turn: mine, target: wanted });
  };
  return {
    get state() { return state; },
    get tags() { return tags; },
    get asked() { return asked; },
    load: (getApp, getTags) => loadInitial({ getApp, getTags, onTags: (t) => { tags = t; }, ask, dispatch, takeTurn, isCurrent }),
    bump: () => { turn += 1; },
  };
}

test('initial load failure keeps target null and retry repeats the full load', async () => {
  const h = makeHarness();
  await h.load(
    () => Promise.reject(new Error('host down')),
    () => Promise.resolve({ tags: ['2.0.0'] }),
  );
  assert.equal(h.state.target, null);
  assert.equal(h.state.error, 'host down');
  assert.deepEqual(h.asked, []);

  await h.load(
    () => Promise.resolve({ tag: '1.0.0', update: { tag: '2.0.0' } }),
    () => Promise.resolve({ tags: ['2.0.0', '1.0.0'] }),
  );
  assert.equal(h.state.error, '');
  assert.deepEqual(h.tags, ['2.0.0', '1.0.0']);
  assert.equal(h.state.target, '2.0.0');
  assert.deepEqual(h.asked, ['2.0.0']);
});

test('a stale initial load response or failure never overwrites a newer turn', async () => {
  const h = makeHarness();
  const app1 = deferred();
  const tags1 = deferred();
  const first = h.load(() => app1.promise, () => tags1.promise);

  const app2 = deferred();
  const tags2 = deferred();
  const second = h.load(() => app2.promise, () => tags2.promise);

  tags2.resolve({ tags: ['2.0.0'] });
  app2.resolve({ tag: '1.0.0', update: null });
  await second;
  assert.deepEqual(h.tags, ['2.0.0']);
  assert.equal(h.state.target, '2.0.0');

  tags1.resolve({ tags: ['old'] });
  app1.resolve({ tag: 'old', update: { tag: 'old-next' } });
  await first;
  assert.deepEqual(h.tags, ['2.0.0']);
  assert.equal(h.state.target, '2.0.0');
  assert.deepEqual(h.asked, ['2.0.0']);

  const lateFailApp = deferred();
  const lateFail = h.load(() => lateFailApp.promise, () => Promise.resolve({ tags: ['3.0.0'] }));
  h.bump();
  lateFailApp.reject(new Error('stale failure'));
  await lateFail;
  assert.equal(h.state.error, '');

  const fail1App = deferred();
  const fail1 = h.load(() => fail1App.promise, () => Promise.resolve({ tags: ['4.0.0'] }));
  await h.load(() => Promise.resolve({ tag: '5.0.0' }), () => Promise.resolve({ tags: ['5.0.0'] }));
  fail1App.reject(new Error('superseded failure'));
  await fail1;
  assert.equal(h.state.error, '');
  assert.equal(h.state.target, '5.0.0');
});

test('helpers are listed by container name and default to empty when absent', () => {
  assert.deepEqual(helperNames(null), []);
  assert.deepEqual(helperNames(review()), []);
  assert.deepEqual(helperNames(review({ helpers: [] })), []);
  assert.deepEqual(
    helperNames(review({ helpers: [{ container: 'librenms_db', ref: 'mariadb:11.4' }, { container: 'librenms_redis', ref: 'redis:7-alpine' }] })),
    ['librenms_db', 'librenms_redis'],
  );
  assert.deepEqual(helperNames(review({ helpers: [{ container: 'immich_db', ref: 'postgres:14' }, { ref: 'empty' }] })), ['immich_db']);
});

test('elapsed wait seconds appear only after five seconds', () => {
  const start = 100_000;
  assert.equal(fmtWaitSeconds(null, start + 10_000), '');
  assert.equal(fmtWaitSeconds(start, start + 4_999), '');
  assert.equal(fmtWaitSeconds(start, start + 5_000), '5s');
  assert.equal(fmtWaitSeconds(start, start + 18_400), '18s');
  assert.equal(fmtWaitSeconds(start, start + 65_000), '1m 05s');
});

test('loadInitial fails explicitly when no candidate version exists without calling ask', async () => {
  const h = makeHarness();
  await h.load(
    () => Promise.resolve({ tag: null, update: null }),
    () => Promise.resolve({ tags: [] }),
  );
  assert.deepEqual(h.asked, []);
  assert.deepEqual(h.tags, []);
  assert.equal(h.state.target, null);
  assert.equal(h.state.error, NO_VERSIONS_MESSAGE);
});

test('a version already found is reviewed at once, with a slow or failed list of the others', async () => {
  const h = makeHarness();
  const tags = deferred();
  await h.load(() => Promise.resolve({ tag: '1.0.0', update: { tag: '2.0.0' } }), () => tags.promise);
  assert.deepEqual(h.asked, ['2.0.0']);
  tags.resolve({ tags: ['2.0.0', '1.0.0'] });
  await new Promise((done) => { setImmediate(done); });
  assert.deepEqual(h.tags, ['2.0.0', '1.0.0']);
  await h.load(() => Promise.resolve({ tag: '1.0.0', update: { tag: '2.0.0' } }), () => Promise.reject(new Error('busy')));
  assert.deepEqual([h.asked, h.state.error], [['2.0.0', '2.0.0'], '']);
});
