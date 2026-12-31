import test from 'node:test';
import assert from 'node:assert/strict';
import { makeLive } from '../live.js';
import { Problem } from '../errors.js';
import { makeStore } from '../store.js';
import { folder } from './helper.js';

const IDS = ['aaaaaaaaaa', 'bbbbbbbbbb', 'cccccccccc'];
const item = (i, over = {}) => ({ id: IDS[i], server: 'pve1', vmid: 9901 + i, tag: '2', digest: `sha256:${'a'.repeat(64)}`, ...over });
const soon = () => new Promise((done) => setTimeout(done, 5));
async function until(check) { for (let i = 0; i < 400; i++) { if (check()) return; await soon(); } assert.fail('it never happened'); }

// A host program with one operation at a time that the test ends by hand.
function fakeHost() {
  const h = { ops: new Map(), asked: [], down: 0 };
  h.link = {
    async ask(verb, args = []) {
      h.asked.push([verb, ...args].join(' '));
      if (h.down > 0) { h.down--; throw new Problem(503, 'The host does not answer.'); }
      if (verb === 'update') {
        const [vmid, tag, , id] = args;
        if (!h.ops.has(id)) {
          if ([...h.ops.values()].some((o) => !o.outcome)) throw new Problem(409, 'Another operation is running on this host.');
          h.ops.set(id, { id, kind: 'update', vmid, tag, name: `app-${vmid}`, step: 'check', outcome: null, detail: '', events: [], wake: [] });
        }
        return { operation: id };
      }
      if (verb === 'status') return show(h.ops.get(args[0]) || (() => { throw new Problem(409, 'No such operation.'); })());
      if (verb === 'operations') return { operations: [...h.ops.values()].map(show) };
      throw new Problem(409, verb);
    },
    async follow(id, from, onEvent) {
      const op = h.ops.get(id);
      let next = from;
      for (;;) {
        for (const e of op.events.filter((x) => x.n >= next)) { next = e.n + 1; onEvent(e); }
        if (op.outcome) return show(op);
        await new Promise((done) => op.wake.push(done));
      }
    },
  };
  const show = ({ events, wake, ...op }) => op;
  h.event = (id, step, text = '') => { const op = h.ops.get(id); op.step = step; op.events.push({ n: op.events.length + 1, t: '', step, kind: text ? 'line' : 'step', text }); op.wake.splice(0).forEach((f) => f()); };
  h.end = (id, outcome) => { const op = h.ops.get(id); op.outcome = outcome; op.events.push({ n: op.events.length + 1, t: '', step: op.step, kind: 'end', text: outcome }); op.wake.splice(0).forEach((f) => f()); };
  return h;
}

function start(t, h, dir = folder(t)) {
  const live = makeLive({ servers: { ids: () => ['pve1'], link: () => h.link }, store: makeStore(dir), retry: 5, name: (_server, vmid) => `app-${vmid}` });
  t.after(() => live.close());
  return { live, dir };
}
function browser(live) {
  const got = [];
  const leave = live.subscribe((type, data) => got.push([type, data]));
  return { got, leave, log: (id) => got.filter(([type, d]) => type === 'log' && d.operation === id).map(([, d]) => d.event.n) };
}

test('runs one at a time and stops at the first that is not updated', async (t) => {
  const h = fakeHost();
  const { live } = start(t, h);
  live.enqueue([item(0), item(1), item(2)]);
  await until(() => h.ops.has(IDS[0]));
  assert.deepEqual(live.queue().map((q) => q.state), ['running', 'waiting', 'waiting']);
  h.end(IDS[0], 'updated');
  await until(() => h.ops.has(IDS[1]));
  h.end(IDS[1], 'rolled-back');
  await until(() => live.queue()[2].state === 'skipped');
  assert.deepEqual(live.queue().map((q) => q.state), ['updated', 'rolled-back', 'skipped']);
  assert.ok(!h.ops.has(IDS[2]));
});

test('after a restart it finds the running operation and follows it to the end', async (t) => {
  const h = fakeHost();
  const first = start(t, h);
  first.live.enqueue([item(0), item(1)]);
  await until(() => h.ops.has(IDS[0]));
  h.event(IDS[0], 'image', 'one');
  first.live.close();
  const { live } = start(t, h, first.dir);
  const page = browser(live);
  live.resume();
  await until(() => page.log(IDS[0]).length === 1);
  h.end(IDS[0], 'updated');
  await until(() => h.ops.has(IDS[1]));
  assert.equal(h.asked.filter((a) => a.startsWith('update') && a.endsWith(IDS[0])).length, 2); // the same ID: harmless
});

test('two requests for the same update share one operation', async (t) => {
  const h = fakeHost();
  const { live } = start(t, h);
  live.enqueue([item(0)]);
  live.enqueue([item(0)]);
  live.enqueue([item(0, { id: IDS[2] })]);
  await until(() => h.ops.size === 1);
  assert.deepEqual(live.queue().map((q) => q.id), [IDS[0]]);
});

test('a lost connection while asking is asked again with the same ID', async (t) => {
  const h = fakeHost();
  h.down = 3;
  const { live } = start(t, h);
  live.enqueue([item(0)]);
  await until(() => h.ops.has(IDS[0]));
  h.end(IDS[0], 'updated');
  await until(() => live.queue()[0].state === 'updated');
});

test('a refusal is shown and stops the queue', async (t) => {
  const h = fakeHost();
  h.ops.set('zzzzzzzzzz', { id: 'zzzzzzzzzz', outcome: null, events: [], wake: [] });
  const { live } = start(t, h);
  live.enqueue([item(0), item(1)]);
  await until(() => live.queue()[1].state === 'skipped');
  assert.deepEqual([live.queue()[0].state, live.queue()[0].error], ['refused', 'Another operation is running on this host.']);
  live.enqueue([item(2)]);
  assert.deepEqual(live.queue().map((q) => q.id), [IDS[2]]); // a new round forgets the finished one
});

test('only what is waiting can be taken out', async (t) => {
  const h = fakeHost();
  const { live } = start(t, h);
  live.enqueue([item(0), item(1)]);
  await until(() => h.ops.has(IDS[0]));
  assert.throws(() => live.remove(IDS[0]), /started/);
  live.remove(IDS[1]);
  assert.deepEqual(live.queue().map((q) => q.id), [IDS[0]]);
  assert.throws(() => live.remove(IDS[1]), (e) => e.status === 404);
});

test('bad items are refused whole', (t) => {
  const { live } = start(t, fakeHost());
  for (const bad of [[], [item(0, { id: 'x' })], [item(0, { vmid: '../1' })], [item(0, { tag: 'a b' })], [item(0, { digest: 'latest' })], [item(0), item(0)], 'no', [null]]) {
    assert.throws(() => live.enqueue(bad), (e) => e.status === 400);
  }
  assert.deepEqual(live.queue(), []);
});

test('a browser that arrives late or comes back gets every event', async (t) => {
  const h = fakeHost();
  const { live } = start(t, h);
  const first = browser(live);
  live.enqueue([item(0)]);
  await until(() => h.ops.has(IDS[0]));
  h.event(IDS[0], 'image', 'one');
  await until(() => first.log(IDS[0]).length === 1);
  first.leave();
  h.event(IDS[0], 'stop', 'two');
  h.event(IDS[0], 'sync', 'three');
  await soon();
  const back = browser(live);
  assert.deepEqual(back.log(IDS[0]), [1, 2, 3]);
  h.end(IDS[0], 'updated');
  await until(() => back.log(IDS[0]).length === 4);
  assert.deepEqual(first.log(IDS[0]), [1]);
  assert.equal(back.got.filter(([type]) => type === 'operation').at(-1)[1].outcome, 'updated');
  assert.deepEqual(browser(live).log(IDS[0]), [1, 2, 3, 4]); // also just after it ended
});

test('an operation started by someone else is followed too', async (t) => {
  const h = fakeHost();
  const { live } = start(t, h);
  await h.link.ask('update', [9901, '2', 'd', IDS[0]]);
  h.event(IDS[0], 'image', 'one');
  const page = browser(live);
  live.notice([{ operation: { id: IDS[0], outcome: null } }, { operation: null }]);
  live.notice([{ operation: { id: IDS[0], outcome: null } }]);
  await until(() => page.log(IDS[0]).length === 1);
  await soon();
  assert.deepEqual(page.log(IDS[0]), [1]);
});

test('a server that is connected again is followed through its new link', async (t) => {
  const h = fakeHost();
  let link = { ...h.link, follow: () => new Promise((done) => { h.cut = () => done(null); }) }; // it was closed
  const live = makeLive({ servers: { ids: () => ['pve1'], link: () => link }, store: makeStore(folder(t)), retry: 5, name: () => 'app' });
  t.after(() => live.close());
  live.enqueue([item(0)]);
  await until(() => h.cut);
  link = h.link;
  h.cut();
  live.resume(['pve1']);
  h.end(IDS[0], 'updated');
  await until(() => live.queue()[0].state === 'updated');
});

test('one ID is never used on two servers', async (t) => {
  const hosts = { pve1: fakeHost(), pve2: fakeHost() };
  const live = makeLive({ servers: { ids: () => Object.keys(hosts), link: (id) => hosts[id].link }, store: makeStore(folder(t)), retry: 5, name: () => 'app' });
  t.after(() => live.close());
  await live.start('pve1', 'update', [9901, '2', 'x'], undefined, IDS[0]);
  await assert.rejects(live.start('pve2', 'update', [9901, '2', 'x'], undefined, IDS[0]), { status: 409 });
  assert.throws(() => live.enqueue([item(0, { server: 'pve2' })]), { status: 409 });
  assert.equal(hosts.pve2.ops.size, 0);
});

test('an operation found after a restart keeps its ID for its server', async (t) => {
  const hosts = { pve1: fakeHost(), pve2: fakeHost() };
  await hosts.pve1.link.ask('update', [9901, '2', 'x', IDS[0]]);
  const live = makeLive({ servers: { ids: () => Object.keys(hosts), link: (id) => hosts[id].link }, store: makeStore(folder(t)), retry: 5, name: () => 'app' });
  t.after(() => live.close());
  live.resume();
  await until(() => live.sourceOf(IDS[0])?.server === 'pve1');
  await assert.rejects(live.start('pve2', 'update', [9901, '2', 'x'], undefined, IDS[0]), { status: 409 });
  assert.equal(hosts.pve2.ops.size, 0);
});
