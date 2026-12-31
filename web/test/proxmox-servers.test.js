import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROXMOX_CMD_NOTE,
  PROXMOX_REMOVE_NOTE,
  buildConnectPayload,
  classifyConnectError,
  proxmoxFormMeta,
} from '../src/lib/proxmox-servers.js';

const sampleProbe = {
  url: 'https://192.0.2.10:8006',
  port: 22,
  certificate: { fingerprint: 'AA:BB:CC' },
  hostKey: 'SHA256:hostkey',
  publicKey: 'ssh-ed25519 AAAAexample oci-console-setup',
  command: 'install -d -m 700 /root/.ssh && ...',
};

test('buildConnectPayload sends publicKey without password and sets id only on reconnect', () => {
  const addPayload = buildConnectPayload({ probe: sampleProbe, port: 2222 });
  assert.deepEqual(addPayload, {
    url: 'https://192.0.2.10:8006',
    port: 2222,
    certificate: 'AA:BB:CC',
    hostKey: 'SHA256:hostkey',
    publicKey: 'ssh-ed25519 AAAAexample oci-console-setup',
  });
  assert.equal('password' in addPayload, false);
  assert.equal('id' in addPayload, false);

  const reconnectPayload = buildConnectPayload({ probe: sampleProbe, port: 22, targetId: 'pve1' });
  assert.equal(reconnectPayload.id, 'pve1');
  assert.equal('password' in reconnectPayload, false);
  assert.equal(buildConnectPayload({ probe: null, port: 22 }), null);
});

test('classifyConnectError restarts on 400 and lets 409 retry with the same command', () => {
  const expired = classifyConnectError({ status: 400, message: 'That key is not valid any more.' });
  assert.equal(expired.action, 'restart');
  assert.match(expired.message, /probe/i);

  const notRun = classifyConnectError({ status: 409, message: 'The command has not been run yet.' });
  assert.equal(notRun.action, 'retry');
  assert.equal(notRun.message, 'The command has not been run yet.');

  const other = classifyConnectError({ status: 503, message: 'Server did not answer.' });
  assert.equal(other.action, 'retry');
});

test('proxmoxFormMeta clearly separates Add and Reconnect modes', () => {
  const add = proxmoxFormMeta(null);
  assert.equal(add.mode, 'add');
  assert.match(add.title, /add/i);
  assert.match(add.subtitle, /no root password/i);

  const rec = proxmoxFormMeta({ id: 'pve2', name: 'pve2' });
  assert.equal(rec.mode, 'reconnect');
  assert.match(rec.title, /reconnect pve2/i);
  assert.notEqual(add.badge, rec.badge);
});

test('command and remove copy cover expiry, root Shell, self-removal, and kept history', () => {
  assert.match(PROXMOX_CMD_NOTE, /20 minutes/i);
  assert.match(PROXMOX_CMD_NOTE, /root/i);
  assert.match(PROXMOX_CMD_NOTE, /Shell/i);
  assert.match(PROXMOX_CMD_NOTE, /removes itself/i);

  assert.match(PROXMOX_REMOVE_NOTE, /keep running/i);
  assert.match(PROXMOX_REMOVE_NOTE, /key and token/i);
  assert.match(PROXMOX_REMOVE_NOTE, /stay on the server/i);
});
