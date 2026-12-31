import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SHARED_LAYERS_LABEL,
  UNUSED_IMAGES_LABEL,
  appsOnDisk,
  dockerContainerStorageBreakdown,
  fmtMeasuredBytes,
  groupDockerStacks,
  joinList,
  ociStorageBreakdown,
  serverStorageTotals,
  stackStorageBreakdown,
  sumPartBytes,
  zoomedAppSegments,
} from '../src/lib/storage.js';

const proxmoxStorage = () => ({
  id: 'proxmox/alpha',
  kind: 'proxmox',
  name: 'alpha',
  at: '2026-12-27T06:00:00Z',
  measuring: false,
  error: null,
  total: 1000,
  used: 400,
  apps: 300,
  other: 100,
  free: 600,
  disks: [
    { id: 'sda', names: ['hdd1'], drives: [{ name: 'sda', model: 'HDD', size: 500, ssd: false }], total: 500, used: 200, apps: 150, other: 50, free: 300 },
    { id: 'sdb', names: ['ssd1'], drives: [{ name: 'sdb', model: 'SSD', size: 500, ssd: true }], total: 500, used: 200, apps: 150, other: 50, free: 300 },
  ],
  parts: [
    { kind: 'system', vmid: 101, key: 'rootfs', path: '/', volume: 'ssd1:vm-101-disk-0', disk: 'sdb', bytes: 100 },
    { kind: 'data', vmid: 101, key: 'mp0', path: '/data', volume: 'ssd1:vm-101-disk-1', disk: 'sdb', bytes: 50 },
    { kind: 'system', vmid: 102, key: 'rootfs', path: '/', volume: 'sda:vm-102-disk-0', disk: 'sda', bytes: 40 },
    { kind: 'data', vmid: 102, key: 'mp0', path: '/photos', volume: 'hdd1:vm-102-disk-1', disk: 'sda', bytes: 110 },
  ],
});

const dockerStorage = () => ({
  id: 'docker/beta',
  kind: 'docker',
  name: 'beta',
  at: '2026-12-27T06:00:00Z',
  measuring: false,
  error: null,
  total: 2000,
  used: 1200,
  apps: 1000,
  other: 200,
  free: 800,
  disks: [
    { id: '/dev/sda1', names: ['/'], drives: [{ name: 'sda', model: 'SSD', size: 500, ssd: true }], total: 500, used: 300, apps: 200, other: 100, free: 200 },
    { id: '/dev/sdb', names: ['/data'], drives: [{ name: 'sdb', model: 'HDD', size: 1500, ssd: false }], total: 1500, used: 900, apps: 800, other: 100, free: 600 },
  ],
  parts: [
    { kind: 'image', source: 'ghcr.io/example/shared:1', disk: '/dev/sda1', bytes: 100, users: ['web', 'worker'] },
    { kind: 'image', source: 'docker.io/library/db:15', disk: '/dev/sda1', bytes: 50, users: ['db'] },
    { kind: 'layer', source: null, disk: '/dev/sda1', bytes: 10, users: ['web'] },
    { kind: 'layers', source: null, disk: '/dev/sda1', bytes: 25, users: [] },
    { kind: 'unused', source: null, disk: '/dev/sda1', bytes: 15, users: [] },
    { kind: 'data', type: 'bind', source: '/data/shared', disk: '/dev/sdb', bytes: 600, users: ['web', 'worker'] },
    { kind: 'data', type: 'bind', source: '/data/db', disk: '/dev/sdb', bytes: 200, users: ['db'] },
    { kind: 'data', type: 'bind', source: '/mnt/nas/archive', disk: null, network: true, bytes: null, users: ['web'] },
    { kind: 'data', type: 'volume', source: 'mystery_vol', disk: null, network: false, bytes: 33, users: ['web'] },
  ],
});

const dockerContainers = [
  { name: 'web', project: 'suite' },
  { name: 'worker', project: 'suite' },
  { name: 'db', project: 'suite' },
  { name: 'brand-new', project: 'suite' },
  { name: 'solo', project: null },
];

test('sumPartBytes preserves null when all entries are unknown and skips null otherwise', () => {
  assert.equal(sumPartBytes([]), 0);
  assert.equal(sumPartBytes([{ bytes: null }, { bytes: undefined }]), null);
  assert.equal(sumPartBytes([{ bytes: null }, { bytes: 42 }, { bytes: 8 }]), 50);
});

test('layers and unused are never attributed to apps and are labeled properly', () => {
  const st = dockerStorage();
  const zoom = zoomedAppSegments(st, { dockerContainers });
  const labels = zoom.map((s) => s.label);
  assert.ok(labels.includes(SHARED_LAYERS_LABEL));
  assert.ok(labels.includes(UNUSED_IMAGES_LABEL));
  // Local sum: shared image 100 + db image 50 + web layer 10 + layers 25 + unused 15 + shared data 600 + db data 200 = 1000
  assert.equal(zoom.reduce((s, x) => s + x.bytes, 0), 1000);

  const onRoot = appsOnDisk(st, '/dev/sda1', { dockerContainers });
  assert.deepEqual(onRoot.apps.map((a) => [a.key, a.label, a.bytes]), [['stack/suite', 'suite', 160]]);
  assert.deepEqual(onRoot.internals.map((i) => [i.label, i.bytes]), [
    [SHARED_LAYERS_LABEL, 25],
    [UNUSED_IMAGES_LABEL, 15],
  ]);
});

test('stackStorageBreakdown counts shared image and shared folder ONCE and excludes network/null parts', () => {
  const st = dockerStorage();
  const br = stackStorageBreakdown(st, 'suite', dockerContainers);

  // Unique local sum: 100 (shared image) + 50 (db image) + 10 (web layer) + 600 (shared data) + 200 (db data) = 960
  // Excluded: layers (25), unused (15), network /mnt/nas/archive (disk: null, bytes: null)
  assert.equal(br.totalBytes, 960);
  assert.equal(br.sharedFolders.length, 1);
  assert.equal(br.sharedImages.length, 1);
  assert.equal(br.networkParts.length, 1);
  assert.equal(br.networkParts[0].source, '/mnt/nas/archive');
  assert.equal(br.networkParts[0].bytes, null);
  assert.equal(br.unknownDiskParts.length, 1);
  assert.equal(br.unknownDiskParts[0].source, 'mystery_vol');

  // Own sizes: web has only layer (10); worker shares everything so has no own parts (null); db has 50 + 200 = 250; brand-new not in measurement (null)
  assert.equal(br.ownByContainer.get('web').bytes, 10);
  assert.equal(br.ownByContainer.get('worker').bytes, null);
  assert.equal(br.ownByContainer.get('db').bytes, 250);
  assert.equal(br.ownByContainer.get('brand-new').bytes, null);

  // Because mystery_vol has an unknown disk (disk: null, network: false), placement verdict is suppressed and total is partial.
  assert.equal(br.splitAcrossDisks, false);
  assert.equal(br.verdict, null);
  assert.equal(br.hasUnknown, true);

  // Without unknown-disk parts, verdict reports split disks cleanly.
  const cleanSt = dockerStorage();
  cleanSt.parts = cleanSt.parts.filter((p) => p.source !== 'mystery_vol');
  const cleanBr = stackStorageBreakdown(cleanSt, 'suite', dockerContainers);
  assert.equal(cleanBr.splitAcrossDisks, true);
  assert.match(cleanBr.verdict, /separate disks/i);

  // Top segments sum to totalBytes exactly (zero double-counting!)
  assert.equal(br.topSegments.reduce((s, x) => s + x.bytes, 0), 960);
});

test('ociStorageBreakdown reports same disk vs separate disk and handles unmeasured containers', () => {
  const st = proxmoxStorage();
  st.parts.push({ kind: 'data', vmid: 102, key: 'mp0', path: '/photos', volume: 'hdd1:vm-102-disk-1', disk: 'sda', bytes: 0 });
  const same = ociStorageBreakdown(st, 101);
  assert.equal(same.measured, true);
  assert.equal(same.systemBytes, 100);
  assert.equal(same.dataBytes, 50);
  assert.equal(same.totalBytes, 150);
  assert.equal(same.sameDisk, true);
  assert.match(same.verdict, /same disk/i);

  // Simulate split disk for 103
  st.parts.push(
    { kind: 'system', vmid: 103, key: 'rootfs', path: '/', volume: 'ssd1:vm-103-disk-0', disk: 'sdb', bytes: 80 },
    { kind: 'data', vmid: 103, key: 'mp0', path: '/media', volume: 'hdd1:vm-103-disk-1', disk: 'sda', bytes: 320 },
  );
  const split = ociStorageBreakdown(st, 103);
  assert.equal(split.sameDisk, false);
  assert.match(split.verdict, /separate disk/i);
  assert.equal(split.totalBytes, 400);

  // Newly created container not in measurement yet
  const missing = ociStorageBreakdown(st, 999);
  assert.equal(missing.measured, false);
  assert.equal(missing.totalBytes, null);
  assert.equal(missing.systemBytes, null);

  // Shared Proxmox disk referencing another app (`same: 101`)
  st.parts.push(
    { kind: 'system', vmid: 104, key: 'rootfs', path: '/', volume: 'ssd1:vm-104-disk-0', disk: 'sdb', bytes: 60 },
    { kind: 'data', vmid: 104, key: 'mp0', path: '/data', volume: 'ssd1:vm-101-disk-1', disk: 'sdb', bytes: null, same: 101 },
  );
  const shared = ociStorageBreakdown(st, 104);
  assert.equal(shared.sharedParts.length, 1);
  assert.equal(shared.sharedParts[0].same, 101);
  assert.equal(shared.systemBytes, 60);
  assert.equal(shared.dataBytes, null);
  assert.equal(shared.totalBytes, 60);
});

test('dockerContainerStorageBreakdown lists shared-with siblings and handles network/unmeasured containers', () => {
  const st = dockerStorage();
  const web = dockerContainerStorageBreakdown(st, 'web');
  assert.equal(web.measured, true);
  assert.equal(web.imageBytes, 100);
  assert.equal(web.layerBytes, 10);
  assert.equal(web.dataBytes, 600);
  assert.equal(web.ownTotalBytes, 10);
  assert.equal(web.totalWithSharedBytes, 710);
  assert.deepEqual(web.imageParts[0].sharedWith, ['worker']);
  assert.deepEqual(web.dataParts[0].sharedWith, ['worker']);
  assert.equal(web.networkParts.length, 1);
  assert.equal(web.networkParts[0].bytes, null);
  assert.equal(web.sameDisk, null);
  assert.equal(web.verdict, null);
  assert.equal(web.hasUnknown, true);

  const cleanSt = dockerStorage();
  cleanSt.parts = cleanSt.parts.filter((p) => p.source !== 'mystery_vol');
  const cleanWeb = dockerContainerStorageBreakdown(cleanSt, 'web');
  assert.equal(cleanWeb.sameDisk, false);
  assert.equal(cleanWeb.verdict, 'Data lives on a separate disk (/data). The image is on /.');

  assert.equal(joinList(['/data', '/']), '/data and /');
  assert.equal(joinList(['/data', '/', '/opt']), '/data, / and /opt');

  const missing = dockerContainerStorageBreakdown(st, 'brand-new');
  assert.equal(missing.measured, false);
  assert.equal(missing.ownTotalBytes, null);
  assert.equal(missing.imageBytes, null);
});

test('groupDockerStacks groups Compose projects and keeps standalone containers separate', () => {
  const grouped = groupDockerStacks(dockerContainers);
  assert.deepEqual(grouped.map((g) => [g.name, g.isStack, g.containers.length]), [
    ['solo', false, 1],
    ['suite', true, 4],
  ]);
  assert.equal(grouped[0].key, 'container/solo');
  assert.equal(grouped[1].key, 'stack/suite');
});

test('standalone container and Compose stack with the same name never mix', () => {
  const homonymContainers = [
    { name: 'media', project: null },
    { name: 'media_web', project: 'media' },
  ];
  const homonymStorage = {
    id: 'docker/srv',
    kind: 'docker',
    name: 'srv',
    at: '2026-12-27T06:00:00Z',
    measuring: false,
    error: null,
    disks: [{ id: '/dev/sda1', names: ['/'], total: 1000, used: 100, apps: 17, other: 83, free: 900 }],
    parts: [
      { kind: 'image', source: 'shared:1', disk: '/dev/sda1', bytes: 10, users: ['media', 'media_web'] },
      { kind: 'layer', source: null, disk: '/dev/sda1', bytes: 7, users: ['media'] },
      { kind: 'layer', source: null, disk: '/dev/sda1', bytes: 5, users: ['media_web'] },
    ],
  };

  const zoom = zoomedAppSegments(homonymStorage, { dockerContainers: homonymContainers });
  const byKey = new Map(zoom.map((s) => [s.key, s]));
  assert.equal(byKey.get('container/media').bytes, 7);
  assert.equal(byKey.get('container/media').to, '/docker/srv/media');
  assert.equal(byKey.get('stack/media').bytes, 5);
  assert.equal(byKey.get('stack/media').to, '/servers/docker/srv/stacks/media');
  assert.equal(byKey.get('internal/cross-shared').bytes, 10);

  const onDisk = appsOnDisk(homonymStorage, '/dev/sda1', { dockerContainers: homonymContainers });
  const diskByKey = new Map(onDisk.apps.map((a) => [a.key, a]));
  assert.equal(diskByKey.get('container/media').bytes, 7);
  assert.equal(diskByKey.get('stack/media').bytes, 5);
  assert.equal(diskByKey.get('cross-shared').bytes, 10);
});

test('unknown-disk data suppresses disk placement verdict and marks partial totals', () => {
  const st = proxmoxStorage();
  st.parts.push(
    { kind: 'system', vmid: 205, key: 'rootfs', path: '/', volume: 'ssd1:vm-205-disk-0', disk: 'sdb', bytes: 100 },
    { kind: 'data', vmid: 205, key: 'mp0', path: '/data', volume: 'ext:vm-205-disk-1', disk: null, network: false, bytes: 50 },
  );
  const res = ociStorageBreakdown(st, 205);
  assert.equal(res.verdict, null);
  assert.equal(res.sameDisk, null);
  assert.equal(res.hasUnknown, true);
  assert.equal(fmtMeasuredBytes(12 * 1024 ** 3, true), 'at least 12.0 GiB');
  assert.equal(fmtMeasuredBytes(null, true), '—');

  assert.equal(serverStorageTotals({ at: null, measuring: false, error: 'boom', parts: [] }).isFirstMeasure, true);
  assert.equal(serverStorageTotals({ at: null, measuring: false, error: 'boom', parts: [] }).measuring, false);
  assert.equal(serverStorageTotals({ at: null, measuring: false, error: 'boom', parts: [] }).error, 'boom');
});

test('Proxmox storage zoomedAppSegments and appsOnDisk scope OCI apps by server', () => {
  const st = proxmoxStorage();
  const ociApps = [
    { server: 'alpha', vmid: 101, name: 'alpha-vault' },
    { server: 'beta', vmid: 101, name: 'beta-paperless' },
    { server: 'alpha', vmid: 102, name: 'alpha-photos' },
  ];
  const zoom = zoomedAppSegments(st, { ociApps });
  const z101 = zoom.find((s) => s.key === 'oci/101');
  assert.equal(z101.label, 'alpha-vault');
  assert.equal(z101.to, '/servers/proxmox/alpha/apps/101');

  const onDisk = appsOnDisk(st, 'sdb', { ociApps });
  const a101 = onDisk.apps.find((a) => a.key === 'oci/101');
  assert.equal(a101.label, 'alpha-vault');
  assert.equal(a101.to, '/servers/proxmox/alpha/apps/101');
});
