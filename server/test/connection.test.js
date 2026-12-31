import assert from 'node:assert/strict';
import test from 'node:test';
import { makeConnections, newId } from '../connection.js';
import { makeStore } from '../store.js';
import { folder } from './helper.js';

const OLD = { url: 'https://192.0.2.5:8006', host: '192.0.2.5', port: 22, name: 'Boss', certificate: 'AA', hostKey: 'SHA256:x', key: 'k', token: 't' };

test('what was kept for the only server goes to its ID, once', (t) => {
  const store = makeStore(folder(t));
  store.write('server', OLD);
  store.write('versions', { 9901: { tag: '1' } });
  store.write('queue', [{ id: 'aaaaaaaaaa', vmid: 9901, state: 'waiting' }]);
  store.write('storage', { proxmox: { at: 1 }, 'docker/media': { at: 2 } });
  for (let i = 0; i < 2; i++) {
    const connections = makeConnections({ store });
    t.after(() => connections.close());
    assert.deepEqual(connections.list().map((c) => c.id), ['boss']);
    assert.equal(connections.get('boss').name(), 'Boss');
    assert.ok(!('key' in connections.get('boss').server()) && !('token' in connections.get('boss').server()));
  }
  assert.deepEqual(store.read('servers'), [{ id: 'boss', ...OLD }]);
  assert.equal(store.read('server'), null);
  assert.deepEqual(store.read('versions-boss'), { 9901: { tag: '1' } });
  assert.deepEqual(store.read('queue'), [{ server: 'boss', id: 'aaaaaaaaaa', vmid: 9901, state: 'waiting' }]);
  assert.deepEqual(store.read('storage'), { 'proxmox/boss': { at: 1 }, 'docker/media': { at: 2 } });
});

test('a conversion that was cut halfway is done again', (t) => {
  const store = makeStore(folder(t));
  store.write('server', OLD);
  store.write('queue', [{ id: 'aaaaaaaaaa', vmid: 9901, state: 'waiting' }]);
  store.write('storage', { proxmox: { at: 1 } });
  const cut = { read: store.read, write(name, value) { if (name === 'servers') throw new Error('ENOSPC'); store.write(name, value); } };
  assert.throws(() => makeConnections({ store: cut }), /ENOSPC/);
  assert.equal(store.read('server').name, 'Boss');
  makeConnections({ store }).close();
  assert.deepEqual(store.read('queue'), [{ server: 'boss', id: 'aaaaaaaaaa', vmid: 9901, state: 'waiting' }]);
  assert.deepEqual(store.read('storage'), { 'proxmox/boss': { at: 1 } });
});

test('without any server there is nothing to convert', (t) => {
  const connections = makeConnections({ store: makeStore(folder(t)) });
  assert.deepEqual(connections.list(), []);
});

test('an ID fits in an address and is not taken', () => {
  assert.deepEqual([newId('PVE 1', []), newId('192.0.2.5', []), newId('boss', ['boss', 'boss-2']), newId('apps', []), newId('--', [])], ['pve-1', 'pve-192-0-2-5', 'boss-3', 'apps-2', 'pve']);
  assert.match(newId('a'.repeat(60), ['a'.repeat(24)]), /^[a-z][a-z0-9-]{0,31}$/);
});
