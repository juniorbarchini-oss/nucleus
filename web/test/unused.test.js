import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeOverview } from '../src/lib/format.js';
import { matchRoute } from '../src/lib/router.js';
import {
  MAX_IMAGES_PER_REMOVE,
  buildRemovePayload,
  combineUnusedHosts,
  groupImagesByHost,
  hostActiveOperation,
  imageDisplayName,
  isUncertainRemoveError,
  parseInventory,
  parseRemoveResult,
  shortImageId,
  storageUnusedCount,
  sumImagesOwnBytes,
  unusedRowKey,
  volumeConfirmName,
} from '../src/lib/unused.js';

test('unused routes map /unused and redirect legacy per-host route', () => {
  assert.deepEqual(matchRoute('/unused'), { page: 'unused' });
  assert.deepEqual(matchRoute('/servers/docker/media/unused'), { page: 'unused', redirect: '/unused' });
});

test('storageUnusedCount sums images and volumes across Docker hosts only', () => {
  assert.equal(storageUnusedCount(null), 0);
  assert.equal(storageUnusedCount({
    servers: [
      { id: 'proxmox/pve1', kind: 'proxmox', unused: null },
      { id: 'docker/media', kind: 'docker', unused: { images: 3, volumes: 2, bytes: 1000 } },
      { id: 'docker/edge', kind: 'docker', unused: { images: 1, volumes: 0, bytes: 500 } },
      { id: 'docker/services', kind: 'docker', unused: null },
    ],
  }), 6);
});

test('combineUnusedHosts sorts by size desc, keys by host, and hides keeps and revision:null', () => {
  const { images, volumes } = combineUnusedHosts({
    media: {
      images: [
        { id: 'sha256:kept', tags: ['immich:old'], own: 9999, keeps: [{ operation: 'op1' }] },
        { id: 'sha256:same', tags: ['a:1'], own: 100 },
        { id: 'sha256:big', tags: ['b:1'], own: 500 },
      ],
      volumes: [
        { name: 'small', bytes: 10, revision: 'r1' },
        { name: 'locked', bytes: 9999, revision: null },
      ],
    },
    edge: {
      images: [
        { id: 'sha256:same', tags: ['a:1'], own: 300 },
      ],
      volumes: [
        { name: 'big', bytes: 400, revision: 'r2' },
      ],
    },
  });

  assert.deepEqual(images.map((i) => [i.host, i.id, i.rowKey]), [
    ['media', 'sha256:big', 'media::sha256:big'],
    ['edge', 'sha256:same', 'edge::sha256:same'],
    ['media', 'sha256:same', 'media::sha256:same'],
  ]);
  assert.deepEqual(volumes.map((v) => [v.host, v.name, v.rowKey]), [
    ['edge', 'big', 'edge::big'],
    ['media', 'small', 'media::small'],
  ]);
});

test('groupImagesByHost groups per host and caps each host at 200', () => {
  const manyMedia = Array.from({ length: 205 }, (_, i) => ({ host: 'media', id: `sha256:${i}`, revision: `r${i}` }));
  const grouped = groupImagesByHost([...manyMedia, { host: 'edge', id: 'sha256:x', revision: 'rx' }]);
  assert.equal(grouped.get('media').length, MAX_IMAGES_PER_REMOVE);
  assert.equal(grouped.get('edge').length, 1);
});

test('imageDisplayName, shortImageId, sumImagesOwnBytes, unusedRowKey, and volumeConfirmName', () => {
  assert.equal(unusedRowKey('media', 'sha256:1'), 'media::sha256:1');
  assert.equal(imageDisplayName({ tags: ['x:1'] }), 'x:1');
  assert.equal(imageDisplayName({ tags: [] }), 'No name');
  assert.equal(shortImageId('sha256:abcdef1234567890'), 'abcdef123456');
  assert.equal(sumImagesOwnBytes([{ own: 100 }, { own: null }, { own: 45 }]), 145);
  assert.equal(volumeConfirmName({ name: 'd0e36a86723bcb7206e5ce8a', anonymous: true }), 'd0e36a86723b');
  assert.equal(volumeConfirmName({ name: 'photos_old', anonymous: false }), 'photos_old');
});

test('buildRemovePayload sends only exact revisions and caps images at 200', () => {
  assert.deepEqual(
    buildRemovePayload('images', [{ id: 'sha256:a', revision: 'r1', place: 'key-1' }]),
    { kind: 'images', place: 'key-1', items: [{ id: 'sha256:a', revision: 'r1' }] },
  );
  assert.deepEqual(
    buildRemovePayload('volumes', [{ name: 'photos_old', revision: 'rev1', place: 'key-1' }]),
    { kind: 'volumes', place: 'key-1', items: [{ name: 'photos_old', revision: 'rev1' }] },
  );
  assert.throws(() => buildRemovePayload('folders', []));
});

test('parseInventory never takes a cut answer for an empty host', () => {
  const whole = { place: 'key-1', images: [], volumes: [] };
  assert.equal(parseInventory(whole), whole);
  for (const bad of [null, {}, { ...whole, place: undefined }, { ...whole, images: {} }, { ...whole, volumes: undefined }, { ...whole, images: [null] },
    { ...whole, images: [{ id: 'a', names: 'x' }] }, { ...whole, volumes: [{ name: 'a', watchers: 'x' }] }]) {
    assert.throws(() => parseInventory(bad), /did not arrive whole/);
  }
  assert.equal(combineUnusedHosts({ media: { ...whole, images: [{ id: 'a' }] } }).images[0].place, 'key-1');
});

test('parseRemoveResult rejects truncated HTTP 200 null or malformed responses', () => {
  assert.deepEqual(parseRemoveResult(null), { ok: false, removed: [], failed: [] });
  assert.deepEqual(parseRemoveResult({}), { ok: false, removed: [], failed: [] });
  assert.deepEqual(parseRemoveResult({ removed: ['a'] }), { ok: false, removed: [], failed: [] });
  assert.deepEqual(parseRemoveResult({ removed: ['a'], failed: [] }), { ok: true, removed: ['a'], failed: [] });
});

test('mergeOverview treats a newer asOf: null reset as a hard boundary in both permutations', () => {
  const olderReading = {
    at: '2026-12-27T12:00:00Z',
    servers: [],
    apps: [],
    docker: [{ host: 'media', name: 'old-app', status: 'running' }],
    sources: {
      proxmox: {},
      docker: {
        media: {
          asOf: '2026-12-27T11:59:55Z',
          machineAt: '2026-12-27T11:59:30Z',
          machine: { os: 'Old Debian', cpu: 0.5 },
          error: null,
          late: false,
        },
      },
    },
  };
  const newerReset = {
    at: '2026-12-27T12:00:10Z',
    servers: [],
    apps: [],
    docker: [],
    sources: {
      proxmox: {},
      docker: {
        media: {
          asOf: null,
          machineAt: null,
          machine: null,
          error: 'connecting',
          late: false,
        },
      },
    },
  };

  for (const res of [mergeOverview(olderReading, newerReset), mergeOverview(newerReset, olderReading)]) {
    assert.equal(res.at, '2026-12-27T12:00:10Z');
    assert.equal(res.sources.docker.media.asOf, null);
    assert.equal(res.sources.docker.media.machine, null);
    assert.equal(res.sources.docker.media.error, 'connecting');
    assert.deepEqual(res.docker, []);
  }
});

test('hostActiveOperation and isUncertainRemoveError', () => {
  const ov = {
    docker: [
      { host: 'edge', name: 'a', operation: { id: 'op1', outcome: null } },
      { host: 'media', name: 'b', operation: { id: 'op2', outcome: 'updated' } },
    ],
  };
  assert.equal(hostActiveOperation(ov, 'edge')?.id, 'op1');
  assert.equal(hostActiveOperation(ov, 'media'), null);
  assert.equal(isUncertainRemoveError({ status: 0 }), true);
  assert.equal(isUncertainRemoveError({ status: 502 }), true);
  assert.equal(isUncertainRemoveError({ status: 409 }), false);
});
