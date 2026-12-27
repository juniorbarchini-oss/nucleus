import test from 'node:test';
import assert from 'node:assert/strict';
import { unusedRoutes } from '../docker/unused.js';
import { Problem } from '../errors.js';

function world({ able = true, busy = false, answer = async () => ({ removed: ['a'], failed: [] }) } = {}) {
  const w = { asked: [], closed: 0, changed: [], place: 'key-1' };
  const routes = new Map();
  unusedRoutes((method, path, role, run) => routes.set(`${method} ${path}`, { role, run }), {
    hosts: { list: () => [{ name: 'media', hostKey: w.place }], apart: (name) => {
      if (name !== 'media') throw new Problem(404, 'There is no such Docker host.');
      return { hasProgram: async () => able, ask: async (...what) => { w.asked.push(what); return answer(); }, close: () => { w.closed += 1; } };
    } },
    engine: { busy: () => busy }, changed: (host) => w.changed.push(host), now: () => 0,
  });
  w.roles = [...routes.values()].map((r) => r.role);
  w.look = (host = 'media') => routes.get('GET /api/docker/hosts/:host/unused').run({ params: { host } });
  w.remove = (body, host = 'media') => routes.get('POST /api/docker/hosts/:host/unused/remove').run({ params: { host }, body: body && { place: 'key-1', ...body } });
  return w;
}
const image = { id: 'sha256:a', revision: 'r' };
const volume = { name: 'lost', revision: 'r' };

test('looking and removing are for administrators and use a connection of their own', async () => {
  const w = world({ answer: async () => ({ images: [] }) });
  assert.deepEqual(w.roles, ['admin', 'admin']);
  assert.deepEqual(await w.look(), { at: '1970-01-01T00:00:00.000Z', place: 'key-1', images: [] });
  assert.deepEqual([w.asked[0][0], w.closed, w.changed], ['unused', 1, []]);
});

test('what was chosen reaches the host as it is, and the disks are measured again', async () => {
  const w = world();
  assert.deepEqual(await w.remove({ kind: 'images', items: [image, { ...image, id: 'sha256:b' }] }), { removed: ['a'], failed: [] });
  assert.deepEqual(w.asked[0].slice(0, 3), ['remove', [], { kind: 'images', items: [image, { ...image, id: 'sha256:b' }] }]);
  assert.deepEqual([w.closed, w.changed], [1, ['media']]);
});

test('volumes go one by one, and nothing unknown is passed on', async () => {
  const w = world();
  for (const body of [null, {}, { kind: 'constructor', items: [{}] }, { kind: 'images', items: [] }, { kind: 'volumes', items: [volume, { ...volume, name: 'b' }] },
    { kind: 'volumes', items: [{ ...volume, force: true }] }, { kind: 'folders', items: [{ path: '/a', revision: 'r' }] }, { kind: 'images', items: [{ ...image, revision: 3 }] }, { kind: 'volumes', items: [null] }]) {
    await assert.rejects(w.remove(body), (e) => e.status === 400);
  }
  assert.deepEqual(w.asked, []);
});

test('another machine with the same name is not touched, nor one that is not said', async () => {
  const w = world();
  w.place = 'key-2';
  await assert.rejects(w.remove({ kind: 'images', items: [image] }), (e) => e.status === 409 && /Look again/.test(e.message));
  await assert.rejects(w.remove({ kind: 'images', items: [image], place: undefined }), (e) => e.status === 400);
  assert.deepEqual([w.asked, w.changed], [[], []]);
});

test('never beside an operation, nor twice at once', async () => {
  await assert.rejects(world({ busy: true }).remove({ kind: 'volumes', items: [volume] }), (e) => e.status === 409);
  let go;
  const w = world({ answer: () => new Promise((done) => { go = done; }) });
  const first = w.remove({ kind: 'volumes', items: [volume] });
  await assert.rejects(w.remove({ kind: 'volumes', items: [volume] }), /being removed/);
  await new Promise((done) => setTimeout(done, 5));
  go({ removed: ['lost'], failed: [] });
  await first;
});

test('a host without the program says what it needs, and one that fails closes too', async () => {
  const w = world({ able: false });
  await assert.rejects(w.look(), /Python 3/);
  assert.equal(w.closed, 1);
  await assert.rejects(world().look('other'), (e) => e.status === 404);
  const broken = world({ answer: async () => { throw new Problem(503, 'gone'); } });
  await assert.rejects(broken.remove({ kind: 'volumes', items: [volume] }), /gone/);
  assert.deepEqual([broken.closed, broken.changed], [1, ['media']], 'it may have been removed all the same');
});
