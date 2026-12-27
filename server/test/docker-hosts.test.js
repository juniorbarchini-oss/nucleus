import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { makeDockerHosts } from '../docker/hosts.js';
import { makeStore } from '../store.js';
import { fakeDocker } from './fake-docker.js';
import { folder } from './helper.js';

const LIMITS = 'print "restrict,from='; // the command that limits the key
const OTHER = 'ssh-ed25519 AAAAother someone@else';

// Commands run in a real shell, in a home folder of their own, where `docker` is a script.
async function machine(t, { compose = true, after = () => {} } = {}) {
  const home = folder(t);
  const keys = path.join(home, '.ssh/authorized_keys');
  fs.mkdirSync(path.join(home, '.ssh'));
  fs.writeFileSync(keys, OTHER, { mode: 0o600 }); // without a final line break
  fs.mkdirSync(path.join(home, 'bin'));
  fs.writeFileSync(path.join(home, 'bin/docker'), `#!/bin/sh\n[ "$1" = compose ] && exit ${compose ? 0 : 1}\necho 29.1\n`, { mode: 0o755 });
  const shell = (text) => {
    try {
      return { code: 0, out: execFileSync('sh', ['-c', text], { env: { HOME: home, PATH: `${home}/bin:${process.env.PATH}`, SSH_CONNECTION: '192.0.2.6 50000 192.0.2.201 22' }, stdio: ['ignore', 'pipe', 'pipe'] }).toString() };
    } catch (e) {
      return { code: e.status, out: `${e.stdout}${e.stderr}` };
    }
  };
  const fake = await fakeDocker(t, {}, { commands: (text) => { const done = shell(text); return after(text, fake) ?? done; } });
  const clock = { now: Date.parse('2026-12-24T20:00:00Z') };
  const dir = folder(t);
  const store = makeStore(dir);
  const make = () => { const made = makeDockerHosts({ store, now: () => clock.now, nameOf: async () => 'services' }); t.after(() => made.close()); return made; };
  const hosts = make();
  const place = { address: '127.0.0.1', port: fake.ssh.port };
  // What the person does: paste the command, here without sudo and with this home.
  const paste = (offer) => {
    shell(offer.command.replaceAll('sudo ', '').replaceAll('/root/', `${home}/`));
    fake.ssh.state.allowed = offer.publicKey;
  };
  return { fake, hosts, make, store, dir, place, paste, clock, lines: () => fs.readFileSync(keys, 'utf8').split('\n').filter(Boolean), files: () => fs.readdirSync(path.join(home, '.ssh')), keys };
}
const wanted = (m, offer, more = {}) => ({ ...m.place, name: 'services', hostKey: offer.hostKey, publicKey: offer.publicKey, ...more });

test('a host is added with one command, and its key ends up good only from here', async (t) => {
  const m = await machine(t);
  const offer = await m.hosts.probe(m.place);
  assert.deepEqual([offer.name, offer.hostKey], ['services', m.fake.ssh.fingerprint]);
  assert.equal(offer.command, `sudo install -d -m 700 /root/.ssh && printf '\\n%s\\n' 'restrict ${offer.publicKey}' | sudo tee -a /root/.ssh/authorized_keys >/dev/null`);
  m.paste(offer);
  assert.deepEqual(m.lines(), [OTHER, `restrict ${offer.publicKey}`]);
  const made = await m.hosts.add(wanted(m, offer));
  assert.deepEqual(made, { name: 'services', ...m.place, hostKey: offer.hostKey, from: '192.0.2.6' });
  assert.deepEqual(m.lines(), [OTHER, `restrict,from="192.0.2.6" ${offer.publicKey}`]);
  assert.equal(fs.statSync(m.keys).mode & 0o777, 0o600);
  assert.equal(m.files().filter((f) => f.startsWith('authorized_keys.oci-console-2026-12-24')).length, 1);
  assert.deepEqual(m.make().list(), [made]);
  assert.ok(!JSON.stringify([offer, made, m.hosts.list()]).includes('PRIVATE'));
});

test('a key that was not offered here, or too long ago, is refused before signing in', async (t) => {
  const m = await machine(t);
  const offer = await m.hosts.probe(m.place);
  m.paste(offer);
  await assert.rejects(m.hosts.add(wanted(m, offer, { publicKey: OTHER })), (e) => e.status === 400);
  await assert.rejects(m.hosts.add(wanted(m, offer, { address: 'localhost' })), (e) => e.status === 400);
  for (const name of ['', 'Services', '../x', 'a b', undefined]) await assert.rejects(m.hosts.add(wanted(m, offer, { name })), (e) => e.status === 400);
  m.clock.now += 16 * 60000;
  await assert.rejects(m.hosts.add(wanted(m, offer)), (e) => e.status === 400);
  assert.deepEqual([m.fake.ssh.state.commands, m.hosts.list()], [[], []]);
});

test('another SSH identity stores nothing', async (t) => {
  const m = await machine(t);
  const offer = await m.hosts.probe(m.place);
  m.paste(offer);
  await assert.rejects(m.hosts.add(wanted(m, offer, { hostKey: `SHA256:${'A'.repeat(43)}` })), (e) => e.status === 503 && /identity/.test(e.message));
  assert.deepEqual(m.make().list(), []);
});

test('without Compose it says so and leaves the key as it was', async (t) => {
  const m = await machine(t, { compose: false });
  const offer = await m.hosts.probe(m.place);
  m.paste(offer);
  await assert.rejects(m.hosts.add(wanted(m, offer)), { message: 'Docker Compose is missing on services.' });
  assert.deepEqual([m.lines()[1], m.hosts.list()], [`restrict ${offer.publicKey}`, []]);
});

test('a line that is not the one given is not touched', async (t) => {
  const m = await machine(t);
  const offer = await m.hosts.probe(m.place);
  m.fake.ssh.state.allowed = offer.publicKey;
  fs.writeFileSync(m.keys, `${OTHER}\n${offer.publicKey}\n`);
  await assert.rejects(m.hosts.add(wanted(m, offer)), /Paste the command as it is/);
  assert.deepEqual([m.lines(), m.files()], [[OTHER, offer.publicKey], ['authorized_keys']]);
});

test('if the limited key does not get in, the file goes back', async (t) => {
  const m = await machine(t, { after: (text, fake) => { if (text.includes(LIMITS)) fake.ssh.state.allowed = null; } });
  const offer = await m.hosts.probe(m.place);
  m.paste(offer);
  await assert.rejects(m.hosts.add(wanted(m, offer)), (e) => e.status === 503 && /Nothing was changed/.test(e.message));
  assert.deepEqual([m.lines(), m.files(), m.hosts.list()], [[OTHER, `restrict ${offer.publicKey}`], ['authorized_keys'], []]);
});

test('the same machine or name is not added twice', async (t) => {
  const m = await machine(t);
  const offer = await m.hosts.probe(m.place);
  m.paste(offer);
  await m.hosts.add(wanted(m, offer));
  const again = await m.hosts.probe(m.place);
  await assert.rejects(m.hosts.add(wanted(m, again)), (e) => e.status === 409 && /already a Docker host called/.test(e.message));
  await assert.rejects(m.hosts.add(wanted(m, again, { name: 'other' })), (e) => e.status === 409 && /already here, as services/.test(e.message));
});

test('removing takes the key away, or says how when the host is off', async (t) => {
  const m = await machine(t);
  for (const off of [false, true]) {
    const offer = await m.hosts.probe(m.place);
    m.paste(offer);
    await m.hosts.add(wanted(m, offer));
    if (off) m.fake.ssh.state.allowed = null;
    if (off) for (const c of m.fake.ssh.state.connections) c.end();
    const { command } = await m.hosts.remove('services');
    if (!off) assert.deepEqual([command, m.lines()], [null, [OTHER]]);
    else assert.equal(command, `sudo sed -i '\\#${offer.publicKey.split(' ')[1]}#d' /root/.ssh/authorized_keys`);
    assert.deepEqual(m.make().list(), []);
    assert.throws(() => m.hosts.link('services'), (e) => e.status === 404);
  }
});

test('two additions of one machine at once: one stays, and nobody else\'s line is lost', async (t) => {
  const m = await machine(t);
  const [one, two] = [await m.hosts.probe(m.place), await m.hosts.probe(m.place)];
  m.paste(two);
  m.paste(one);
  const [a, b, c] = await Promise.allSettled([m.hosts.add(wanted(m, one)), m.hosts.add(wanted(m, two, { name: 'other' })), m.hosts.add(wanted(m, one))]);
  assert.deepEqual([a.status, b.reason.status, c.reason.status], ['fulfilled', 409, 400]);
  assert.deepEqual(m.lines(), [OTHER, `restrict ${two.publicKey}`, `restrict,from="192.0.2.6" ${one.publicKey}`]);
});

test('going back keeps a key that someone added meanwhile', async (t) => {
  const NEW = 'ssh-ed25519 AAAAnew late@comer';
  let keys;
  const m = await machine(t, { after: (text, fake) => { if (text.includes(LIMITS)) { fake.ssh.state.allowed = null; fs.appendFileSync(keys, `${NEW}\n`); } } });
  keys = m.keys;
  const offer = await m.hosts.probe(m.place);
  m.paste(offer);
  await assert.rejects(m.hosts.add(wanted(m, offer)), /Nothing was changed/);
  assert.deepEqual([m.lines(), m.files()], [[OTHER, `restrict ${offer.publicKey}`, NEW], ['authorized_keys']]);
});

test('if going back fails, it says so and how to take the key out', async (t) => {
  const m = await machine(t, { after: (text, fake) => { if (text.includes(LIMITS)) fake.ssh.state.allowed = null; return text.includes('print "restrict " k') ? { code: 1, out: '' } : undefined; } });
  const offer = await m.hosts.probe(m.place);
  m.paste(offer);
  await assert.rejects(m.hosts.add(wanted(m, offer)), (e) => e.status === 503 && /still there/.test(e.message) && e.message.includes('sudo sed') && !/Nothing was changed/.test(e.message));
});

test('a link to the keys file stays a link', async (t) => {
  const m = await machine(t);
  fs.renameSync(m.keys, `${m.keys}2`);
  fs.symlinkSync(`${m.keys}2`, m.keys);
  const offer = await m.hosts.probe(m.place);
  m.paste(offer);
  await m.hosts.add(wanted(m, offer));
  assert.ok(fs.lstatSync(m.keys).isSymbolicLink());
  assert.match(m.lines()[1], /^restrict,from=/);
});

test('trying again after the answer was lost finds the key already limited', async (t) => {
  let lost = false;
  const m = await machine(t, { after: (text) => { if (text.includes(LIMITS) && !lost) { lost = true; return { code: 255, out: '' }; } } });
  const offer = await m.hosts.probe(m.place);
  m.paste(offer);
  await assert.rejects(m.hosts.add(wanted(m, offer)), (e) => e.status === 409);
  assert.equal((await m.hosts.add(wanted(m, offer))).from, '192.0.2.6');
  assert.equal(m.lines().length, 2);
});
