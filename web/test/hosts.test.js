import test from 'node:test';
import assert from 'node:assert/strict';
import { byHand, canCheckUpdates, canUpdate, checkOneResult, entriesOf, filterCards, hostCards, totalsOf } from '../src/lib/hosts.js';

const docker = (host, name, more = {}) => ({ kind: 'docker', host, name, project: null, status: 'running', health: null, image: 'docker.io/library/redis', tag: '7', ports: [], memory: { used: 10, total: 100 }, cpu: 0.01, self: false, update: null, operation: null, ...more });
const oci = (vmid, name, more = {}) => ({ server: 'pve1', vmid, name, status: 'running', listed: true, allowed: true, image: 'docker.io/a/b', tag: '1', memory: { used: 5, total: 50 }, cpu: 0.02, disks: [], update: null, operation: null, ...more });
const machine = { os: 'Debian GNU/Linux 13 (trixie)', uptime: 60, cores: 4, load: [0, 0, 0], cpu: 0.5, memory: { used: 1, total: 4 }, storages: [{ name: '/', used: 10, total: 100 }, { name: '/data', used: 95, total: 100 }] };
const update = (blocked) => ({ tag: '8', digest: 'sha256:x', ...(blocked === undefined ? {} : { blocked }) });
const WHY = [{ code: 'database', message: 'It uses a database.' }];
const picture = (more = {}) => ({
  servers: [{ id: 'pve1', name: 'pve1', version: '9.3.1', uptime: 100, host: { cpu: 0.1, cores: 8, memory: { used: 2, total: 8 }, storages: [{ name: 'local', used: 1, total: 10 }] } }],
  apps: [oci(120, 'pihole')], docker: [docker('media', 'jellyfin'), docker('media', 'old', { status: 'stopped' })],
  sources: { proxmox: { pve1: { proxmox: { asOf: 'a', error: null }, host: { asOf: 'a', error: null } } }, docker: { media: { asOf: 'b', error: null, machine }, empty: { asOf: null, error: 'No answer.', machine: null } } }, ...more,
});

test('every machine has a card with the same parts, known or not', () => {
  const cards = hostCards(picture());
  assert.deepEqual(cards.map((c) => [c.name, c.kind, c.system]), [['pve1', 'oci', 'Proxmox VE 9.3.1'], ['empty', 'docker', 'Docker host'], ['media', 'docker', 'Debian 13']]);
  assert.equal(new Set(cards.map((c) => Object.keys(c).join())).size, 1);
  assert.deepEqual([cards[2].storage, cards[1].storage, cards[1].memory], [{ used: 105, total: 200 }, { used: null, total: null }, { used: null, total: null }]);
  assert.deepEqual(totalsOf(cards), { containers: 3, running: 2, stopped: 1, updates: 0, hosts: 3, online: 2 });
  assert.deepEqual(hostCards(null), []);
  assert.deepEqual(hostCards(picture({ servers: [], apps: [] })).map((c) => c.name), ['empty', 'media']);
});

test('hostCards keeps same vmid on two Proxmox servers completely separate', () => {
  const cards = hostCards({
    servers: [
      { id: 'pve1', name: 'pve1', version: '9.3.1', uptime: 100, host: { cpu: 0.1, cores: 8, memory: { used: 2, total: 8 }, storages: [] } },
      { id: 'pve2', name: 'pve2', version: '9.3.1', uptime: 100, host: { cpu: 0.2, cores: 6, memory: { used: 3, total: 8 }, storages: [] } },
    ],
    apps: [
      oci(202, 'vaultwarden', { server: 'pve1', update: update() }),
      oci(202, 'paperless', { server: 'pve2', status: 'stopped' }),
    ],
    docker: [],
    sources: {
      proxmox: {
        pve1: { proxmox: { asOf: 'a', error: null }, host: { asOf: 'a', error: null } },
        pve2: { proxmox: { asOf: 'a', error: null }, host: { asOf: 'a', error: null } },
      },
      docker: {},
    },
  });
  assert.deepEqual(cards.map((c) => [c.key, c.rows.map((r) => [r.key, r.name, r.to])]), [
    ['oci/pve1', [['oci/pve1/202', 'vaultwarden', '/servers/proxmox/pve1/apps/202']]],
    ['oci/pve2', [['oci/pve2/202', 'paperless', '/servers/proxmox/pve2/apps/202']]],
  ]);
  assert.equal(cards[0].updates, 1);
  assert.equal(cards[1].stopped, 1);
});

test('an update counts only where it can be done from here', () => {
  assert.equal(canUpdate(docker('a', 'x', { update: update([]) })), true);
  assert.equal(canUpdate(docker('a', 'x', { update: update(null) })), true, 'not known: the review says it');
  assert.equal(canUpdate(docker('a', 'x', { update: update() })), true);
  for (const more of [{}, { update: update(WHY) }, { update: update([]), self: true }, { update: update([]), operation: { id: 'x' } }]) assert.equal(canUpdate(docker('a', 'x', more)), false);
  assert.equal(canUpdate(docker('a', 'nucleus', { image: 'ghcr.io/juniorbarchini-oss/nucleus', self: true, update: update([]) })), true);
  assert.equal(canUpdate(docker('a', 'nucleus', { image: 'ghcr.io/juniorbarchini-oss/nucleus', self: true, update: update(WHY) })), false);
  assert.equal(canUpdate(docker('a', 'nucleus', { image: 'localhost/oci-console', self: true, update: update([]) })), false);
  assert.equal(canUpdate(oci(1, 'x', { update: update() })), true);
  for (const more of [{ listed: false }, { allowed: false }]) assert.equal(canUpdate(oci(1, 'x', { update: update(), ...more })), false);
  assert.deepEqual(byHand(docker('a', 'x', { update: update(WHY) })), ['It uses a database.']);
  assert.equal(byHand(docker('a', 'x', { update: update([]) })), null);
});

test('what needs attention comes with the worst first, and no update that is not possible', () => {
  const apps = [docker('media', 'off', { status: 'stopped' }), docker('media', 'sick', { health: 'unhealthy' }), docker('media', 'new', { update: update([]) }), docker('media', 'held', { update: update(WHY) })];
  const card = hostCards(picture({ docker: apps })).find((c) => c.name === 'media');
  assert.deepEqual(card.attention.map((a) => a.text), ['sick', 'Storage /data', 'off', 'new']);
  assert.equal(hostCards(picture()).find((c) => c.name === 'empty').attention[0].text, 'No answer.');
  assert.deepEqual(hostCards(picture())[0].attention, []);
});

test('the parts of a Compose project go together, and one alone does not', () => {
  const rows = hostCards(picture({ docker: [docker('media', 'db', { project: 'site', memory: { used: 30 } }), docker('media', 'web', { project: 'site', status: 'stopped', update: update([]) }), docker('media', 'single', { project: 'single', memory: { used: 90 } }), docker('media', 'site')] })).find((c) => c.name === 'media').rows;
  const entries = entriesOf(rows, 'memory');
  assert.deepEqual(entries.map((e) => [e.name, Boolean(e.group)]), [['single', false], ['site', true], ['site', false]]);
  assert.equal(new Set(entries.map((e) => e.key)).size, 3);
  const group = entries[1];
  assert.deepEqual([group.running, group.parts.length, group.updates, group.memory.used, group.tone], [1, 2, 1, 40, 'warn']);
  assert.deepEqual(entriesOf(rows, 'name').map((e) => e.name), ['single', 'site', 'site']);
});

test('the filter hides rows, not what the card says of the machine', () => {
  const cards = hostCards(picture());
  const found = filterCards(cards, { query: ' JELLY ' });
  assert.deepEqual(found.map((c) => [c.name, c.shown.length, c.running, c.stopped]), [['media', 1, 1, 1]]);
  assert.equal(filterCards(cards, { query: 'media' })[0].shown.length, 2);
  assert.deepEqual(filterCards(cards, { kind: 'oci' }).map((c) => c.name), ['pve1']);
  assert.equal(filterCards(cards, { query: 'docker.io/library/redis' })[0].name, 'media');
  assert.equal(filterCards(cards).length, 3);
});

test('canCheckUpdates hides built, localhost, digest-pinned, and manage-only containers', () => {
  assert.equal(canCheckUpdates(docker('media', 'radarr', { image: 'lscr.io/linuxserver/radarr', tag: '5.21.1', digest: 'sha256:abc' })), true);
  assert.equal(canCheckUpdates(docker('media', 'local', { built: true })), false);
  assert.equal(canCheckUpdates(docker('edge', 'self', { image: 'localhost/oci-console', tag: 'local' })), false);
  assert.equal(canCheckUpdates(docker('edge', 'pinned', { image: 'docker.io/library/nginx', tag: null, digest: 'sha256:abc' })), false);
  assert.equal(canCheckUpdates(docker('edge', 'pinned2', { image: 'docker.io/library/nginx@sha256:abc', tag: '1' })), false);
  assert.equal(canCheckUpdates(oci(202, 'vaultwarden')), true);
  assert.equal(canCheckUpdates(oci(202, 'manage', { image: null, tag: null })), false);
  assert.equal(canCheckUpdates(oci(202, 'unlisted', { listed: false })), false);
  assert.equal(canCheckUpdates(oci(202, 'pinned', { tag: null, digest: 'sha256:abc' })), false);
});

test('checkOneResult reports error verbatim, update found, or up to date', () => {
  assert.deepEqual(checkOneResult({ checked: [{ host: 'media', name: 'radarr', error: 'Registry refused (429).' }] }, { update: null }), {
    kind: 'error', message: 'Registry refused (429).',
  });
  assert.deepEqual(checkOneResult({ checked: [{ server: 'pve1', vmid: 202, error: null }] }, { update: null, checkError: 'Timeout' }), {
    kind: 'error', message: 'Timeout',
  });
  assert.deepEqual(checkOneResult({ checked: [{ host: 'media', name: 'radarr', error: null }] }, { update: { tag: '5.22.0' } }), {
    kind: 'found', message: null,
  });
  assert.deepEqual(checkOneResult({ checked: [{ host: 'media', name: 'radarr', error: null }] }, { update: null }), {
    kind: 'up-to-date', message: 'Up to date.',
  });
  const entry = { host: 'media', name: 'radarr', error: null };
  for (const [res, app] of [[{ checked: [] }, { update: null }], [null, { update: null }], [{ checked: [entry] }, null]]) {
    assert.equal(checkOneResult(res, app).kind, 'error');
  }
});
