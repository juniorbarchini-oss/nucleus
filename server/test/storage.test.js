import assert from 'node:assert/strict';
import test from 'node:test';
import { Problem } from '../errors.js';
import { makeStorage, ofDocker, ofProxmox, shape } from '../storage.js';

const GB = 1e9;
const PVE = {
  disks: [{ id: 'sda', names: ['hdd1'], drives: [], total: 2000 * GB, used: 700 * GB }, { id: 'sdb', names: ['hdd2'], drives: [], total: 2000 * GB, used: 10 * GB }],
  parts: [{ kind: 'system', vmid: 202, disk: 'sdb', bytes: 2 * GB }, { kind: 'data', vmid: 202, disk: 'sdb', bytes: 1 * GB }, { kind: 'data', vmid: 202, disk: null, bytes: 9 * GB }, { kind: 'data', vmid: 203, disk: 'sdb', bytes: null }],
};
const MEDIA = { disks: [{ id: '/dev/sda1', names: ['/'], drives: [], total: 40 * GB, used: 24 * GB }], parts: [{ kind: 'image', disk: '/dev/sda1', bytes: 18 * GB, users: ['jellyfin'] }] };

function world(more = {}) {
  const saved = {};
  const w = { time: 1e12, asked: [], saved, hosts: { media: 'm-1' }, place: 'key-1', busy: false, answers: { pve1: PVE, media: MEDIA }, ...more };
  const measure = (name) => async () => {
    w.asked.push(name);
    const answer = w.answers[name];
    await w.wait;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  w.make = () => makeStorage({
    store: { read: (name, none) => (saved[name] ? JSON.parse(saved[name]) : none), write: (name, value) => { if (w.full) throw new Error('ENOSPC'); saved[name] = JSON.stringify(value); } },
    proxmox: () => (w.place ? [{ id: 'pve1', name: 'pve1', place: w.place, busy: false, measure: measure('pve1') }] : []),
    docker: () => Object.entries(w.hosts).map(([name, place]) => ({ name, place, names: w.names, busy: w.busy, measure: measure(name) })), now: () => w.time,
  });
  w.storage = w.make();
  return w;
}
const settle = () => new Promise((done) => setTimeout(done, 5));
const by = (seen, id) => seen.servers.find((s) => s.id === id);

test('what the apps take, the rest and what is free add up to the disk', () => {
  const seen = shape(PVE);
  assert.deepEqual(seen.disks.map((d) => [d.id, d.apps, d.other, d.free].map((n) => (typeof n === 'number' ? n / GB : n))), [['sda', 0, 700, 1300], ['sdb', 3, 7, 1990]]);
  assert.deepEqual([seen.total, seen.used, seen.apps, seen.other, seen.free].map((n) => n / GB), [4000, 710, 3, 707, 3290]);
  const more = shape({ disks: [{ id: 'a', total: 10, used: 4 }], parts: [{ disk: 'a', bytes: 5 }] });
  assert.deepEqual([more.apps, more.other, more.free, more.unplaced], [4, 0, 6, 0]);
  assert.deepEqual([seen.unplaced / GB, seen.disks.length], [9, 2]);
});

test('the first look measures, and the answer is kept for the next time', async () => {
  const w = world();
  const first = w.storage.read();
  assert.deepEqual(first.servers.map((s) => [s.id, s.name, s.kind, s.at, s.measuring, s.total]), [['proxmox/pve1', 'pve1', 'proxmox', null, true, null], ['docker/media', 'media', 'docker', null, true, null]]);
  await w.storage.look();
  assert.deepEqual(w.asked.sort(), ['media', 'pve1'], 'one reading serves everybody');
  const seen = by(w.make().read(), 'docker/media');
  assert.deepEqual([seen.at, seen.measuring, seen.error, seen.apps], [new Date(w.time).toISOString(), false, null, 18 * GB]);
});

test('it is measured again after six hours, or when something changed there, but not during an operation', async () => {
  const w = world();
  await w.storage.look();
  await w.storage.look();
  assert.equal(w.asked.length, 2);
  w.storage.changed('docker/media');
  w.busy = true;
  await w.storage.look();
  assert.equal(w.asked.length, 2);
  w.busy = false;
  await w.storage.look();
  assert.deepEqual(w.asked.slice(2), ['media']);
  w.storage.changed('proxmox/pve1');
  await w.storage.look();
  assert.deepEqual(w.asked.slice(3), ['pve1']);
  w.time += 6 * 3600000;
  await w.storage.look();
  assert.equal(w.asked.length, 6);
});

test('a new container is measured without waiting for the next time, but not over and over', async () => {
  const w = world({ names: ['jellyfin'] });
  await w.storage.look();
  w.names = ['jellyfin', 'radarr'];
  assert.equal(by(w.storage.read(), 'docker/media').measuring, false, 'it was measured just now');
  w.time += 5 * 60000;
  assert.equal(by(w.storage.read(), 'docker/media').measuring, true);
  await settle();
  w.time += 5 * 60000;
  w.names = ['radarr']; // one that went away is no news
  await w.storage.look();
  w.names = null; // the host does not answer after a restart
  await w.make().look();
  assert.deepEqual(w.asked.slice(2), ['media']);
});

test('figures kept without the names of the containers are measured once more, and only once', async () => {
  const w = world();
  await w.storage.look(); // the list was not known yet, or an earlier version kept them
  w.names = ['jellyfin'];
  w.storage = w.make();
  await w.storage.look();
  assert.equal(w.asked.length, 2);
  for (let i = 0; i < 2; i += 1) {
    w.time += 5 * 60000;
    await w.storage.look();
  }
  assert.deepEqual(w.asked.slice(2), ['media']);
});

test('one that fails says why, keeps its last figures and does not hide the other', async () => {
  const w = world();
  await w.storage.look();
  w.answers.media = new Problem(503, 'The host took too long to answer.');
  w.time += 6 * 3600000;
  await w.storage.look();
  const seen = w.storage.read();
  assert.deepEqual([by(seen, 'docker/media').error, by(seen, 'docker/media').used, by(seen, 'proxmox/pve1').error], ['The host took too long to answer.', 24 * GB, null]);
  const count = w.asked.length;
  await w.storage.look();
  assert.equal(w.asked.length, count, 'it is not asked again at once');
  w.answers.media = MEDIA;
  w.time += 3600000;
  await w.storage.look();
  assert.equal(by(w.storage.read(), 'docker/media').error, null);
});

test('a program that is too old, or a host without Python, is told in words, and its connection ends', async () => {
  const says = (error) => ({ storage: async () => { throw error; } });
  await assert.rejects(ofProxmox(says(new Problem(409, 'Unknown request. Commands: apps, check.'))), /older than the console/);
  await assert.rejects(ofProxmox(says(new Problem(503, 'The host dropped.'))), /dropped/);
  const closed = [];
  const link = (able, ask) => ({ hasProgram: async () => able, ask, close: () => closed.push(able) });
  await assert.rejects(ofDocker(link(false)), /python3-yaml/);
  const says2 = { sizes: { disks: [], parts: [] }, unused: { images: [{ own: 5, keeps: [] }, { own: 90, keeps: [{}] }], volumes: [{ bytes: 2, revision: 'r' }, { bytes: null, revision: null }] } };
  assert.deepEqual(await ofDocker(link(true, async (verb) => says2[verb])), { ...says2.sizes, unused: { images: 1, volumes: 1, bytes: 7 } }, 'neither what an app keeps to go back nor what cannot be removed is counted');
  const half = async (verb) => { if (verb === 'unused') throw new Problem(503, 'late'); return says2[verb]; };
  assert.deepEqual(await ofDocker(link(true, half)), { ...says2.sizes, unused: null });
  assert.deepEqual(closed, [false, true, true]);
});

test('nothing is measured beside an operation, whoever asks', async () => {
  const w = world({ busy: true });
  assert.equal(by(w.storage.read(), 'docker/media').measuring, false);
  assert.throws(() => w.storage.start('docker/media'), { status: 409 });
  assert.deepEqual(w.storage.start().measuring, ['proxmox/pve1']);
  assert.deepEqual(w.asked, ['pve1']);
});

test('an answer that is not understood is not kept', async (t) => {
  t.mock.method(console, 'error', () => {});
  const w = world({ answers: { pve1: {}, media: MEDIA } });
  await w.storage.look();
  assert.deepEqual([by(w.storage.read(), 'proxmox/pve1').error, by(w.storage.read(), 'proxmox/pve1').at], ['The answer could not be understood or kept. The details are in the console\'s log.', null]);
});

test('a full disk does not take the console down, and the last figures stay', async (t) => {
  t.mock.method(console, 'error', () => {});
  const w = world();
  await w.storage.look();
  w.full = true;
  w.answers.media = { disks: [], parts: [] };
  w.storage.start('docker/media');
  await settle();
  const seen = by(w.storage.read(), 'docker/media');
  assert.match(seen.error, /or kept/);
  assert.equal(seen.used, 24 * GB);
});

test('another machine with the same name gets neither the figures nor the errors of the one before', async () => {
  for (const end of [PVE, new Problem(503, 'gone')]) {
    const w = world({ answers: { pve1: end, media: end === PVE ? MEDIA : end } });
    let go;
    w.wait = new Promise((done) => { go = done; });
    w.storage.read();
    w.place = 'key-2';
    w.hosts = { media: 'm-2' };
    go();
    await settle();
    w.wait = new Promise(() => {});
    assert.deepEqual(w.storage.read().servers.map((s) => [s.at, s.error, s.measuring]), [[null, null, true], [null, null, true]]);
    assert.equal(w.saved.storage, undefined);
  }
});

test('what was taken out leaves nothing behind, and a new try forgets the last error', async () => {
  const w = world();
  await w.storage.look();
  w.hosts = {};
  w.storage.start('proxmox/pve1');
  await settle();
  assert.deepEqual(Object.keys(JSON.parse(w.saved.storage)), ['proxmox/pve1']);
  assert.throws(() => w.storage.start('docker/media'), { status: 404 });
  w.answers.pve1 = new Problem(409, 'old');
  w.storage.start('proxmox/pve1');
  await settle();
  assert.equal(by(w.storage.read(), 'proxmox/pve1').error, 'old');
  w.answers.pve1 = PVE;
  w.storage.changed('proxmox/pve1'); // the program was installed again
  await w.storage.look();
  assert.equal(by(w.storage.read(), 'proxmox/pve1').error, null);
});

const found = (own) => ({ images: [{ own, keeps: [] }], volumes: [] });
const bytes = (w, id = 'docker/media') => by(w.storage.read(), id).unused?.bytes;

test('what somebody saw unused is known also before the disks are', async () => {
  const w = world();
  w.answers.media = new Problem(503, 'late');
  await w.storage.look();
  w.storage.looking('media')(found(5));
  w.storage.looking('other')(found(9));
  assert.deepEqual([by(w.make().read(), 'docker/media').unused, by(w.storage.read(), 'docker/media').at], [{ images: 1, volumes: 0, bytes: 5 }, null]);
});

test('of two looks the one that began last counts, and one that fails takes nothing away', async () => {
  const w = world();
  let go;
  w.wait = new Promise((done) => { go = done; });
  w.answers.media = { ...MEDIA, unused: { images: 1, volumes: 0, bytes: 1 } };
  const measuring = w.storage.look();
  w.time += 1000;
  const [first, second] = [w.storage.looking('media'), (w.time += 1000, w.storage.looking('media'))];
  second(found(3));
  first(found(2));
  go();
  await measuring;
  assert.equal(bytes(w), 3);
  w.time += 6 * 3600000;
  w.answers.media = { ...MEDIA, unused: null };
  await w.storage.look();
  assert.equal(bytes(w), 3);
});

test('two looks that begin at the same instant keep their order', async () => {
  const w = world();
  const [first, second] = [w.storage.looking('media'), w.storage.looking('media')];
  second(found(3));
  first(found(2));
  assert.equal(bytes(w), 3);
});

test('what changed while it was being measured is measured again in the next round', async () => {
  const w = world();
  let go;
  w.wait = new Promise((done) => { go = done; });
  w.answers.media = { ...MEDIA, unused: { images: 2, volumes: 0, bytes: 2 } };
  const measuring = w.storage.look();
  w.storage.changed('docker/media');
  w.answers.media = { ...MEDIA, unused: { images: 1, volumes: 0, bytes: 1 } };
  w.storage.looking('media')(found(0));
  go();
  await measuring;
  assert.equal(bytes(w), 0, 'what was seen before the change does not come back');
  await w.storage.look();
  assert.deepEqual([w.asked.slice(2), bytes(w)], [['media'], 1]);
  await w.storage.look();
  assert.equal(w.asked.length, 3);
});

test('a look at a host that was changed for another meanwhile says nothing of the new one', async () => {
  const w = world();
  await w.storage.look();
  const late = w.storage.looking('media');
  w.hosts.media = 'm-2';
  late(found(5));
  assert.equal(by(w.storage.read(), 'docker/media').unused, null);
});

test('disks without what is unused are measured again within the hour, and at once if they are from before it was known', async () => {
  const w = world();
  w.answers.media = { ...MEDIA, unused: null };
  await w.storage.look();
  await w.storage.look();
  assert.equal(w.asked.length, 2);
  w.time += 3600000;
  w.answers.media = { ...MEDIA, unused: { images: 0, volumes: 0, bytes: 0 } };
  await w.storage.look();
  await w.storage.look();
  assert.deepEqual(w.asked.slice(2), ['media']);
  const old = JSON.parse(w.saved.storage);
  for (const seen of Object.values(old)) delete seen.began;
  w.saved.storage = JSON.stringify(old);
  await w.make().look();
  assert.deepEqual(w.asked.slice(3), ['media']);
});
