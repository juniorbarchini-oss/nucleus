import assert from 'node:assert/strict';
import test from 'node:test';
import { Problem } from '../errors.js';
import { makeLive } from '../live.js';
import { makeNotify } from '../notify.js';
import { makeStore } from '../store.js';
import { makeSystems, readSystem } from '../systems.js';
import { folder } from './helper.js';

const LIBC = 'Inst libc6 [2.41-1] (2.41-2 Debian-Security:13/stable-security, Debian:13.8/stable [amd64]) []';
const BASH = 'Inst bash [5.2-1] (5.2-2 Debian:13.8/stable [amd64])';
const ID = 'abcdefghi2';
const say = (...lines) => ['os Debian GNU/Linux 13 (trixie)', ...lines, 'end', ''].join('\n');
const until = async (what) => {
  for (let i = 0; i < 400; i++) {
    if (await what()) return;
    await new Promise((done) => setTimeout(done, 5));
  }
  assert.fail('it did not happen');
};

test('what a system says is read, security first', () => {
  const seen = readSystem(say('boot a-1', BASH, LIBC, 'Inst new-one (1.0 Debian:13.8/stable [all])', 'kernel 6.12.123', 'asked', 'stale dbus-daemon'));
  assert.deepEqual(seen.updates, [
    { name: 'libc6', from: '2.41-1', to: '2.41-2', security: true },
    { name: 'bash', from: '5.2-1', to: '5.2-2', security: false },
    { name: 'new-one', from: null, to: '1.0', security: false },
  ]);
  assert.deepEqual(seen.restart, { kernel: '6.12.123', programs: ['dbus-daemon'], asked: true });
  assert.equal(readSystem(say('boot a-1')).restart, null);
  assert.equal(readSystem('other\n'), null);
  assert.throws(() => readSystem('os Debian\n'), /could not be read/);
});

// A Docker host and a Proxmox server with one container. Each machine is what its answers say.
function place(t, { dir = folder(t), clock = { now: Date.now() }, webhook = true } = {}) {
  const store = makeStore(dir);
  if (webhook) store.write('notify', { discord: 'https://discord.com/api/webhooks/1/a' });
  const said = [];
  const world = {
    dir, clock, said, store, calls: [], discord: 204,
    host: { look: say('boot h-1', BASH), log: '', state: 'unknown' }, box: { look: say('boot c-1', LIBC), log: '', state: 'unknown' },
    guests: [{ vmid: 309, name: 'pihole2', uid: 'u1', running: true }], silent: false,
  };
  const status = (one, from) => `${one.state}\n${Buffer.from(Buffer.from(one.log).subarray(from - 1)).toString('base64')}`;
  const docker = {
    names: () => ['hpbian'], list: () => [{ name: 'hpbian', hostKey: 'k' }],
    link: () => ({ run: async (args, { input }) => {
      assert.match(input, /^# The updates of one Debian/);
      const [verb, ...rest] = args.slice(4);
      world.calls.push(['hpbian', verb, ...rest]);
      if (world.host.down) throw new Problem(503, 'The host does not answer.');
      if (verb === 'look') return { code: 0, out: world.host.look };
      if (verb === 'status') return { code: 0, out: status(world.host, Number(rest[1])) };
      return { code: 0, out: verb === 'restart' ? 'boot h-1\nrestarting\n' : `${world.host.answer ?? 'started'}\n` };
    } }),
  };
  const boss = { id: 'boss', name: () => 'BOSS', ask: async (verb, args) => {
    world.calls.push([verb, ...args]);
    if (world.silent) throw new Problem(503, 'The host does not answer.');
    if (verb === 'systems') return { systems: world.guests };
    if (verb === 'system-look') {
      if (world.hold) { world.held = true; await world.hold; }
      return { text: world.box.look };
    }
    if (verb === 'system-status') return { text: status(world.box, args[3]) };
    if (verb === 'system-update') return { snapshot: `nucleus-${args[2]}` };
    return {};
  } };
  const live = makeLive({ servers: { ids: () => [], link: () => null }, store, name: String, retry: 5 });
  const notify = makeNotify({ store, send: async (_url, { body }) => {
    if (world.discord === 204) said.push(JSON.parse(body).content);
    return { ok: world.discord === 204, status: world.discord };
  } });
  const systems = makeSystems({ store, live, docker, proxmox: () => world.servers ?? [boss], notify, taken: () => world.taken ?? false, now: () => clock.now, pause: 5 });
  t.after(() => { systems.close(); live.close(); });
  return Object.assign(world, { systems, live });
}

test('every system is found and read, and only the security updates are told, once', async (t) => {
  const w = place(t);
  await w.systems.look();
  assert.deepEqual(w.systems.list().map((s) => [s.id, s.name, s.waiting, s.security]), [['docker.hpbian', 'hpbian', 1, 0], ['lxc.boss.309', 'pihole2', 1, 1]]);
  assert.deepEqual(w.said, ['🔴 **pihole2** on BOSS: 1 new security update (libc6).']);
  assert.equal('uid' in w.systems.list()[1], false);
  await w.systems.check();
  assert.equal(w.said.length, 1);
  w.box.look = say('boot c-1', LIBC.replace('2.41-2', '2.41-3'));
  await w.systems.check('lxc.boss.309');
  assert.equal(w.said.length, 2);
});

test('the lists of packages are read again twice a day, and sooner after a failure', async (t) => {
  const w = place(t);
  const fresh = () => w.calls.filter((c) => c[0] === 'system-look' && c[3] === 'fresh').length;
  await w.systems.look();
  await w.systems.look();
  assert.equal(fresh(), 1);
  w.clock.now += 12 * 3600e3;
  w.box.look = say('boot c-1', 'failed E: no network');
  await w.systems.look();
  assert.equal(fresh(), 2);
  assert.equal(w.systems.one('lxc.boss.309').error, 'E: no network');
  w.clock.now += 3600e3;
  w.box.look = say('boot c-1');
  await w.systems.look();
  assert.equal(fresh(), 3);
  assert.equal(w.systems.one('lxc.boss.309').error, null);
});

test('a new container is told and checked, and another one with its number starts again', async (t) => {
  const w = place(t);
  await w.systems.look();
  w.guests = [...w.guests, { vmid: 310, name: 'fresh', uid: 'u2', running: true }];
  await w.systems.look();
  assert.ok(w.said.includes('🆕 New Debian system found: **fresh** on BOSS. Its updates are checked from now on.'));
  w.silent = true; // a server that does not answer loses nothing
  await w.systems.look();
  assert.equal(w.systems.list().length, 3);
  w.silent = false;
  w.guests = [{ vmid: 309, name: 'other', uid: 'u9', running: false }];
  await w.systems.look();
  assert.deepEqual(w.systems.list().map((s) => [s.name, s.waiting]), [['hpbian', 1], ['other', 0]]);
  await assert.rejects(w.systems.update('lxc.boss.309', ID), /other is off/);
});

test('what Discord did not take is told later', async (t) => {
  const w = place(t);
  w.discord = 500;
  await w.systems.look();
  w.discord = 204;
  await w.systems.look();
  assert.equal(w.said.length, 1);
});

test('an update is followed to its end and leaves the restart pending until it happens', async (t) => {
  const w = place(t);
  await w.systems.look();
  w.box.state = 'running';
  w.box.log = 'Unpacking libc6 ñ\nSetting';
  assert.deepEqual(await w.systems.update('lxc.boss.309', ID), { operation: ID });
  assert.deepEqual(await w.systems.update('lxc.boss.309', ID), { operation: ID }); // the same request again
  assert.equal(w.calls.filter((c) => c[0] === 'system-update').length, 1);
  await assert.rejects(w.systems.update('lxc.boss.309', 'abcdefghi3'), /An operation is running on pihole2/);
  await until(() => w.systems.operation(ID).events.some((e) => e.text === 'Unpacking libc6 ñ'));
  assert.equal(w.systems.list()[1].operation.id, ID);
  w.box.log += ' up libc6\n';
  w.box.state = 'ended 0';
  w.box.look = say('boot c-1', 'stale nginx');
  await until(() => w.systems.operation(ID).outcome);
  const op = w.systems.operation(ID);
  assert.equal(op.outcome, 'updated');
  assert.match(op.detail, /pihole2 was not restarted/);
  assert.equal(op.snapshot, `nucleus-${ID}`);
  assert.deepEqual(op.events.map((e) => e.text).slice(1, 3), ['Unpacking libc6 ñ', 'Setting up libc6']);
  assert.deepEqual(w.systems.one('lxc.boss.309').restart.programs, ['nginx']);

  await assert.rejects(w.systems.restart('lxc.boss.309', 'abcdefghi4', 'pihole'), /Type the name, pihole2/);
  await w.systems.restart('lxc.boss.309', 'abcdefghi4', 'pihole2');
  w.box.look = say('boot c-2');
  await until(() => w.systems.operation('abcdefghi4').outcome === 'restarted');
  assert.equal(w.systems.one('lxc.boss.309').restart, null);
});

test('an update that fails, or that never began, says so', async (t) => {
  const w = place(t);
  await w.systems.look();
  w.host.state = 'ended 100';
  w.host.log = 'E: broken\n';
  await w.systems.update('docker.hpbian', ID);
  await until(() => w.systems.operation(ID).outcome);
  assert.equal(w.systems.operation(ID).outcome, 'failed');
  w.host.answer = 'busy';
  await assert.rejects(w.systems.update('docker.hpbian', 'abcdefghi3'), /Another update/);
  assert.equal(w.systems.operation('abcdefghi3'), null);
  w.taken = true;
  await assert.rejects(w.systems.update('docker.hpbian', 'abcdefghi5'), /An app is being changed/);
});

test('the console that comes back goes on with what was running, also with its own host', async (t) => {
  const w = place(t);
  await w.systems.look();
  await w.systems.restart('docker.hpbian', ID, 'hpbian');
  w.host.down = true;
  w.systems.close();
  w.live.close();
  const again = place(t, w);
  again.host.look = say('boot h-2');
  again.systems.resume();
  await until(() => again.systems.operation(ID).outcome === 'restarted');
  assert.equal(again.systems.busy('hpbian'), false);
});

test('a container that took the number of another does not end its restart, and one that was never asked is not told as done', async (t) => {
  const w = place(t);
  await w.systems.look();
  await w.systems.restart('lxc.boss.309', ID, 'pihole2');
  w.guests = [{ vmid: 309, name: 'pihole2', uid: 'u9', running: true }];
  await w.systems.look();
  await until(() => w.systems.operation(ID).outcome);
  assert.equal(w.systems.operation(ID).outcome, 'failed');
  w.systems.close();
  w.live.close();
  w.store.write('system-operations', [{ id: 'abcdefghi3', kind: 'system-restart', system: 'docker.hpbian', uid: 'k', name: 'hpbian', created: new Date().toISOString(), step: 'restart', outcome: null, detail: '', events: [] }]);
  const again = place(t, w);
  again.systems.resume();
  await until(() => again.systems.operation('abcdefghi3').outcome);
  assert.match(again.systems.operation('abcdefghi3').detail, /Nothing was done/);
});

test('a list that could not be read does not make what was told new again', async (t) => {
  const w = place(t);
  await w.systems.look();
  w.box.look = say('boot c-1', 'failed E: no network');
  await w.systems.check();
  w.box.look = say('boot c-1');
  await w.systems.look(); // the same lists, without reading them again
  w.box.look = say('boot c-1', LIBC);
  await w.systems.check();
  assert.equal(w.said.length, 1);
});

test('a restart goes only to the container that was confirmed', async (t) => {
  const w = place(t);
  await w.systems.look();
  let answer;
  w.hold = new Promise((done) => { answer = done; });
  const restart = w.systems.restart('lxc.boss.309', ID, 'pihole2');
  await until(() => w.held);
  w.guests = [{ vmid: 309, name: 'other', uid: 'u9', running: true }];
  const look = w.systems.look();
  await until(() => w.systems.list().some((s) => s.name === 'other'));
  w.hold = null;
  answer();
  await Promise.all([restart, look]);
  assert.deepEqual(w.calls.filter((c) => c[0] === 'system-restart'), [['system-restart', 309, 'u1']]);
});

test('one that does not come back is told after a while', async (t) => {
  const w = place(t);
  await w.systems.look();
  await w.systems.restart('docker.hpbian', ID, 'hpbian');
  w.host.down = true;
  const asked = w.calls.length;
  await until(() => w.calls.length > asked + 1); // what was asked before it went off has ended
  w.clock.now += 16 * 60000;
  await until(() => w.systems.operation(ID).outcome === 'failed');
  assert.match(w.systems.operation(ID).detail, /did not come back/);
});

test('what waits stays while something is installed, and what is kept back is said', async (t) => {
  const w = place(t);
  await w.systems.look();
  w.box.look = say('boot c-1', 'busy', 'broken');
  w.clock.now += 12 * 3600e3;
  await w.systems.look();
  assert.equal(w.systems.list()[1].waiting, 1);
  const before = w.calls.length;
  await w.systems.look(); // a check that could not be made is made again soon
  assert.ok(w.calls.slice(before).some((c) => c[0] === 'system-look' && c[3] === 'fresh'));
  w.box.look = say('boot c-1', LIBC);
  await w.systems.check();
  assert.equal(w.said.length, 1); // it was told before
  w.box.state = 'ended 0';
  w.box.look = say('boot c-1', 'kept nginx');
  await w.systems.update('lxc.boss.309', ID);
  await until(() => w.systems.operation(ID).outcome);
  assert.match(w.systems.operation(ID).detail, /except what would remove other packages: nginx/);
});

test('an update without a connection is not given up, and a restart needs an answer first', async (t) => {
  const w = place(t);
  await w.systems.look();
  w.host.state = 'running';
  await w.systems.update('docker.hpbian', ID);
  w.host.down = true;
  w.clock.now += 3600e3;
  const asked = w.calls.length;
  await until(() => w.calls.length > asked + 3);
  assert.equal(w.systems.operation(ID).outcome, null);
  w.host.down = false;
  w.host.state = 'ended 99';
  await until(() => w.systems.operation(ID).outcome === 'failed');
  w.host.down = true;
  await assert.rejects(w.systems.restart('docker.hpbian', 'abcdefghi3', 'hpbian'), /does not answer/);
});

test('a webhook is tried before it is kept, and never shown', async (t) => {
  const store = makeStore(folder(t));
  let status = 404;
  const notify = makeNotify({ store, send: async () => ({ ok: status === 204, status }) });
  const discord = 'https://discord.com/api/webhooks/123/abc-DEF_1';
  await assert.rejects(notify.set({ discord: 'https://evil.example/api/webhooks/1/a' }), /not the address/);
  await assert.rejects(notify.set({ discord }), /no longer has/);
  assert.deepEqual(notify.state(), { discord: false });
  status = 204;
  assert.deepEqual(await notify.set({ discord }), { discord: true });
  assert.deepEqual(notify.forget(), { discord: false });
  await assert.rejects(notify.test(), /no Discord webhook/);
});
