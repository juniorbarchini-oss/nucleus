import test from 'node:test';
import assert from 'node:assert/strict';
import { dockerRoutes } from '../docker/routes.js';

test('an app that runs the same image as the console is not updated from it, because they change together', async () => {
  const seen = (name, tag, self = false) => ({ host: 'edge', name, image: 'docker.io/a/console', tag, self });
  const list = [seen('console', '1.0', true), seen('twin', '1.0'), seen('other', '2.0')];
  const asked = [];
  const routes = new Map();
  dockerRoutes((method, path, role, run) => routes.set(`${method} ${path}`, run), {
    hosts: {}, tags: null, show: () => {}, versions: { reviewed: () => {}, get: () => ({ update: null }) }, probe: async () => ({ digest: 'd' }),
    apps: { one: async (host, name) => list.find((a) => a.name === name), overview: async () => ({ docker: list }), checkable: () => list, changed: () => {} },
    engine: { update: async (host, id, wanted) => asked.push(wanted.name), review: async () => ({ problems: [] }) },
  });
  const update = (name) => routes.get('POST /api/docker/:host/:name/update')({
    params: { host: 'edge', name }, body: { id: 'a'.repeat(10), tag: '1.0', digest: `sha256:${'a'.repeat(64)}`, revision: 'b'.repeat(64), accept: { outside: [], changed: [] } },
  });
  for (const name of ['console', 'twin']) await assert.rejects(update(name), (e) => e.status === 409 && /cannot update itself/.test(e.message));
  await update('other');
  assert.deepEqual(asked, ['other']);
  // Its own released image is the exception: the host changes it while the console is away.
  const alone = new Map();
  dockerRoutes((method, path, role, run) => alone.set(`${method} ${path}`, run), {
    hosts: {}, tags: null, show: () => {}, versions: { reviewed: () => {}, get: () => ({ update: null }) }, probe: async () => ({ digest: 'd' }), own: 'docker.io/a/console',
    apps: { one: async (host, name) => list.find((a) => a.name === name), overview: async () => ({ docker: list }), checkable: () => list, changed: () => {} },
    engine: { update: async (host, id, wanted) => asked.push(wanted.name), review: async () => ({ problems: [] }) },
  });
  assert.deepEqual((await alone.get('GET /api/docker/:host/:name/review')({ params: { host: 'edge', name: 'console' }, url: new URL('http://x/?tag=1.1') })).problems, []);
  const review = (name) => routes.get('GET /api/docker/:host/:name/review')({ params: { host: 'edge', name }, url: new URL('http://x/?tag=1.0') });
  assert.deepEqual((await review('twin')).problems.map((p) => p.code), ['self']);
  assert.deepEqual((await review('other')).problems, []);
});

test('what the last check found is reviewed as it is, without asking the registry again', async () => {
  const mine = { host: 'media', name: 'radarr', image: 'lscr.io/a/radarr', tag: 'latest', digest: 'old', digests: ['old'] };
  const [asked, reviewed] = [[], []];
  let time = Date.parse('2026-12-27T12:00:00.000Z');
  const routes = new Map();
  dockerRoutes((method, path, role, run) => routes.set(`${method} ${path}`, run), {
    hosts: {}, show: () => {}, versions: { reviewed: () => {}, get: () => ({ update: { tag: 'latest', digest: 'found' }, checkedAt: '2026-12-27T00:00:00.000Z' }) }, now: () => time,
    tags: async () => { asked.push('tags'); return []; }, probe: async (app, tag) => { asked.push(tag); return { digest: 'asked' }; },
    apps: { one: async () => mine, overview: async () => ({ docker: [mine] }), checkable: () => [mine], changed: () => {} },
    engine: { review: async (host, name, tag, digest) => { reviewed.push([tag, digest]); return { problems: [] }; } },
  });
  const params = { host: 'media', name: 'radarr' };
  const review = (tag) => routes.get('GET /api/docker/:host/:name/review')({ params, url: new URL(`http://x/?tag=${tag}`) });
  assert.deepEqual(await routes.get('GET /api/docker/:host/:name/tags')({ params }), { tags: ['latest'] });
  await review('latest');
  assert.deepEqual(asked, []);
  await review('develop');
  assert.deepEqual([asked, reviewed], [['develop'], [['latest', 'found'], ['develop', 'asked']]]);
  time += 13 * 3600e3; // no check ended well for a day
  await review('latest');
  assert.deepEqual(reviewed.at(-1), ['latest', 'asked']);
});
