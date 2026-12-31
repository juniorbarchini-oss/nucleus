import test from 'node:test';
import assert from 'node:assert/strict';
import { dockerImageLabel, dockerTone, liveDocker, mergeOverview } from '../src/lib/format.js';
import { matchRoute } from '../src/lib/router.js';

const app = (host, name, project = null, more = {}) => ({ host, name, project, status: 'running', health: null, ...more });

test('the page of a container is recognised, with dots and underscores in its name', () => {
  assert.deepEqual(matchRoute('/docker/services/librenms_db.1'), { page: 'docker', host: 'services', name: 'librenms_db.1' });
  for (const bad of ['/docker/services', '/docker/Bad/x', '/docker/a/b/c', '/docker/a/%2e%2e']) assert.equal(matchRoute(bad).page, 'notfound');
});

test('the image and the colour of the state', () => {
  assert.equal(dockerImageLabel({ image: 'docker.io/library/redis', tag: '7' }), 'redis:7');
  assert.equal(dockerImageLabel({ image: 'docker.io/pihole/pihole', tag: null }), 'pihole/pihole');
  assert.equal(dockerImageLabel({ image: 'ghcr.io/a/b', tag: 'v1' }), 'ghcr.io/a/b:v1');
  assert.equal(dockerImageLabel({ image: null, tag: null }), 'Image without a name');
  assert.deepEqual([app('a', 'b'), app('a', 'b', null, { health: 'unhealthy' }), app('a', 'b', null, { health: 'starting' }), app('a', 'b', null, { status: 'restarting' }), app('a', 'b', null, { status: 'stopped' })].map(dockerTone), ['good', 'bad', 'warn', 'warn', 'off']);
});

test('a late picture does not put a Docker host back in time, and the others advance', () => {
  const at = (s) => `2026-12-24T20:00:0${s}Z`;
  const picture = (a, b, name) => ({
    servers: [{ id: 'pve1', name: 'pve1', version: '9.3.1', uptime: 100 }],
    apps: [], docker: [app('a', name), app('b', name)],
    sources: { proxmox: { pve1: { proxmox: { asOf: at(1), error: null }, host: { asOf: at(1), error: null } } }, docker: { a: { asOf: at(a), error: null }, b: { asOf: at(b), error: null } } },
  });
  const merged = mergeOverview(picture(5, 1, 'old'), picture(3, 4, 'new'));
  assert.deepEqual(merged.docker.map((d) => [d.host, d.name]), [['a', 'old'], ['b', 'new']]);
  assert.equal(merged.sources.docker.a.asOf, at(5));
  const next = picture(6, 6, 'new');
  assert.equal(mergeOverview(merged, next), next);
  const without = { ...next, docker: [], sources: { ...next.sources, docker: {} } };
  assert.deepEqual(mergeOverview(next, without).docker, []); // the hosts were removed
});

test('with Proxmox behind, the Docker hosts still advance', () => {
  const picture = (pve, docker, name) => ({
    servers: [{ id: 'pve1', name: 'pve1', version: '9.3.1', uptime: 100 }],
    apps: [], docker: [app('a', name)],
    sources: { proxmox: { pve1: { proxmox: { asOf: pve }, host: { asOf: pve } } }, docker: { a: { asOf: docker, error: null } } },
  });
  const merged = mergeOverview(picture('2026-12-24T20:00:09Z', '2026-12-24T20:00:01Z', 'old'), picture('2026-12-24T20:00:02Z', '2026-12-24T20:00:03Z', 'new'));
  assert.deepEqual([merged.docker[0].name, merged.sources.proxmox.pve1.proxmox.asOf], ['new', '2026-12-24T20:00:09Z']);
});

test('an old picture neither brings a removed host back nor hides a new one', () => {
  const picture = (at, hosts) => ({ at, servers: [], apps: [], docker: hosts.map((h) => app(h, 'x')), sources: { proxmox: {}, docker: Object.fromEntries(hosts.map((h) => [h, { asOf: at, error: null }])) } });
  const [early, later] = ['2026-12-24T20:00:01Z', '2026-12-24T20:00:05Z'];
  const removed = mergeOverview(picture(later, ['a']), picture(early, ['a', 'b']));
  assert.deepEqual([removed.docker.map((d) => d.host), Object.keys(removed.sources.docker), removed.at], [['a'], ['a'], later]);
  const added = mergeOverview(picture(later, ['a', 'b']), picture(early, ['a']));
  assert.deepEqual(added.docker.map((d) => d.host), ['a', 'b']);
});

test('the detail wins over an earlier list, and a later list over the detail', () => {
  const detail = { ...app('a', 'x', null, { status: 'stopped' }), asOf: '2026-12-24T20:00:05Z', mounts: [] };
  const row = app('a', 'x', null, { memory: { used: 1 }, cpu: 0 });
  assert.equal(liveDocker(detail, row, '2026-12-24T20:00:04Z').status, 'stopped');
  assert.equal(liveDocker(detail, row, '2026-12-24T20:00:06Z').status, 'running');
  assert.equal(liveDocker(detail, undefined, null), detail);
});
