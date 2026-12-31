import test from 'node:test';
import assert from 'node:assert/strict';
import { group, makeUsage, memoryOf } from '../usage.js';

const stats = (usage, inactive) => ({ memory_stats: { usage, stats: { inactive_file: inactive } } });

test('matches docker stats', () => {
  assert.equal(memoryOf(stats(1000, 300)), 700);
  assert.equal(memoryOf({ memory_stats: { usage: 1000, stats: { total_inactive_file: 400, inactive_file: 100 } } }), 600);
  assert.equal(memoryOf(stats(1000, 1000)), 1000);
  assert.equal(memoryOf(stats(1000, 2000)), 1000);
  assert.equal(memoryOf({ memory_stats: { usage: 1000 } }), 1000);
  assert.equal(memoryOf(stats(0, 0)), 0);
  for (const nothing of [{ memory_stats: {} }, {}, null]) assert.equal(memoryOf(nothing), null);
});

test('six containers of one compose project are one group', () => {
  const names = ['librenms', 'librenms_db', 'librenms_redis', 'librenms-syslogng-1', 'dispatcher', 'librenms-1'];
  const docker = [{ endpoint: 'services', error: null, containers: names.map((name, i) => ({ name, project: 'librenms', memory: i === 4 ? null : 10 * (i + 1) })) }];
  const { groups, sources } = group(docker, [{ name: 'pve1', error: null, apps: [] }]);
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
  const { groups, sources } = group(docker, [{ name: 'pve1', error: null, apps: [{ name: 'beszel', memory: 9 }, { name: 'off', memory: null }] }]);
  assert.deepEqual(groups.map((g) => [g.name, g.kind, g.where, g.memory, g.single]), [
    ['web', 'docker', 'media', 50, true], ['beszel', 'oci', 'pve1', 9, false], ['web', 'docker', 'services', 5, true],
    ['off', 'oci', 'pve1', null, false], ['web', 'docker', 'services', null, true],
  ]);
  assert.deepEqual(groups[1].parts, [{ name: 'beszel', memory: 9 }]);
  assert.deepEqual(sources[3], { name: 'old', error: 'It is off.' });
});

test('joins the OCI apps and the containers of the Docker hosts', async () => {
  const docker = async () => [
    { endpoint: 'services', error: null, ids: ['a'], containers: [{ name: 'web', project: null, memory: 11 }] },
    { endpoint: 'media', error: 'It is off.', ids: [], containers: [] },
  ];
  const { groups, sources } = await makeUsage({ docker, oci: async () => [{ name: 'pve1', error: null, apps: [{ name: 'beszel', memory: 9 }] }] }).read();
  assert.deepEqual(groups.map((g) => [g.name, g.kind, g.where, g.memory]), [['web', 'docker', 'services', 11], ['beszel', 'oci', 'pve1', 9]]);
  assert.deepEqual(sources, [{ name: 'pve1', error: null }, { name: 'services', error: null }, { name: 'media', error: 'It is off.' }]);
});
