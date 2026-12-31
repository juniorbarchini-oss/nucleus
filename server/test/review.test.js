// Cases found in the review of stage 1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHostLink, newKey } from '../hostlink.js';
import { makeLive } from '../live.js';
import { makeStore } from '../store.js';
import { firstFree } from '../proxmox.js';
import { fakeSsh } from './fakes.js';
import { folder } from './helper.js';

const pair = newKey();
async function linked(t, command, options) {
  const fake = await fakeSsh(t, { command });
  fake.state.allowed = pair.public;
  const link = makeHostLink({ host: '127.0.0.1', port: fake.port, key: pair.private, fingerprint: fake.fingerprint, retry: 10, ...options });
  t.after(() => link.close());
  return link;
}

test('a request the host never answers ends with an error', async (t) => {
  let silent = true;
  const link = await linked(t, () => (silent ? null : '{"ok": 1}\n'), { patience: 500 });
  await assert.rejects(link.ask('apps'), (e) => e.status === 503 && /too long/.test(e.message));
  silent = false;
  assert.deepEqual(await link.ask('apps'), { ok: 1 });
});

test('a damaged event is asked for again instead of stopping the console', async (t) => {
  let times = 0;
  const link = await linked(t, (command) => {
    if (command.startsWith('status')) return `${JSON.stringify({ outcome: times > 1 ? 'updated' : null })}\n`;
    return ++times === 1 ? '{"n": 1}\nnot json\n' : '{"n": 2}\n';
  });
  const got = [];
  assert.equal((await link.follow('abcdefghij', 1, (e) => got.push(e.n))).outcome, 'updated');
  assert.deepEqual(got, [1, 2]);
});

test('work for one server never reaches another', (t) => {
  const store = makeStore(folder(t));
  const live = makeLive({ servers: { ids: () => ['pve1', 'pve2'], link: () => null }, store, name: String, retry: 5 });
  t.after(() => live.close());
  const item = { vmid: 9901, tag: '2', digest: `sha256:${'a'.repeat(64)}` };
  live.enqueue([{ ...item, id: 'aaaaaaaaaa', server: 'pve1' }, { ...item, id: 'bbbbbbbbbb', server: 'pve2' }]);
  assert.deepEqual([live.busy('pve1'), live.busy('pve2')], [true, true]);
  live.forget('pve1');
  assert.deepEqual([live.busy('pve1'), live.busy('pve2'), live.queue().map((i) => i.server), store.read('queue').length], [false, true, ['pve2'], 1]);
});

test('an empty list of allowed containers proposes none', () => {
  assert.equal(firstFree(new Set(), ''), null);
  assert.equal(firstFree(new Set([100]), null), 101);
  assert.equal(firstFree(new Set([9900]), '9900-9901 202'), 9901);
});
