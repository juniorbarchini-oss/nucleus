import test from 'node:test';
import assert from 'node:assert/strict';
import ssh2 from 'ssh2';
import { hostKeyOf, install, makeHostLink, newKey } from '../hostlink.js';
import { fakeSsh } from './fakes.js';

const pair = newKey();
const event = (n, kind = 'line') => `${JSON.stringify({ n, kind, text: `${n}` })}\n`;

async function until(good) {
  for (let i = 0; !good(); i++) {
    assert.ok(i < 500, 'it did not happen in 10 seconds');
    await new Promise((done) => setTimeout(done, 20));
  }
}

async function linked(t, command, { link: patience, ...options } = {}) {
  const fake = await fakeSsh(t, { command, ...options });
  fake.state.allowed = pair.public;
  const link = makeHostLink({ host: '127.0.0.1', port: fake.port, key: pair.private, fingerprint: fake.fingerprint, retry: 20, ...patience });
  t.after(() => link.close());
  return { fake, link };
}

test('ask sends the request and returns the answer', async (t) => {
  const { fake, link } = await linked(t, (command, input) => `${JSON.stringify({ command, input })}\n`);
  assert.deepEqual(await link.ask('enroll', [9901], { a: 'secret' }), { command: 'enroll 9901', input: '{"a":"secret"}' });
  await Promise.all([link.ask('apps'), link.ask('disks')]);
  assert.equal(fake.state.connections.size, 1);
});

test('ask returns the program\'s error text', async (t) => {
  const { link } = await linked(t, () => '{"error": "Another operation is running on this host."}\n');
  await assert.rejects(link.ask('apps'), (e) => e.status === 409 && e.message === 'Another operation is running on this host.');
});

test('arguments with spaces or control characters are refused before connecting', async (t) => {
  const { fake, link } = await linked(t, () => '{}\n');
  for (const bad of ['a b', 'a\nb', '', 'é', undefined]) await assert.rejects(link.ask('tags', [bad]), /not valid/);
  assert.equal(fake.state.commands.length, 0);
});

test('a list of versions that is late cuts nothing else', async (t) => {
  const others = [];
  const { fake, link } = await linked(t, (command, _input, channel) => {
    if (command === 'tags slow') return null; // it never answers
    if (command === 'tags quick') return '{"tags": ["1"]}\n';
    others.push(channel);
    return null;
  }, { link: { tagsPatience: 2000 } });
  const answers = Promise.all([link.ask('apps'), link.ask('disks')]);
  await assert.rejects(link.tags('slow'), /too long/);
  assert.deepEqual(await link.tags('quick'), ['1']);
  for (const channel of others) { channel.write('{"done": true}\n'); channel.exit(0); channel.end(); }
  assert.deepEqual(await answers, [{ done: true }, { done: true }]);
  await until(() => fake.state.connections.size === 1); // only that of the requests stays
});

test('measuring the disks has a connection of its own, also when it is late', async (t) => {
  let channel;
  const { link } = await linked(t, (command, _input, c) => {
    if (command === 'apps') channel = c;
    return null;
  }, { link: { patience: 1500 } });
  const late = assert.rejects(link.storage(), /too long/);
  await new Promise((done) => setTimeout(done, 700));
  const answer = link.ask('apps');
  await late;
  channel.write('{"apps": []}\n');
  channel.exit(0);
  channel.end();
  assert.deepEqual(await answer, { apps: [] });
});

test('at most four lists are read at once, and closing ends them', async (t) => {
  const waiting = [];
  const { link } = await linked(t, (command, _input, channel) => {
    if (!command.startsWith('tags')) return '{}\n';
    waiting.push(channel);
    return null;
  });
  const lists = Array.from({ length: 6 }, (_, i) => link.tags(`i${i}`).then(() => 'read', (e) => e.status));
  await until(() => waiting.length === 4);
  assert.deepEqual(await link.ask('apps'), {});
  assert.equal(waiting.length, 4);
  link.close();
  assert.deepEqual(await Promise.all(lists), Array(6).fill(503));
});

test('a changed host key is refused and says so', async (t) => {
  const { link, fake } = await linked(t, () => '{}\n');
  assert.equal(await hostKeyOf('127.0.0.1', fake.port), fake.fingerprint);
  const other = makeHostLink({ host: '127.0.0.1', port: fake.port, key: pair.private, fingerprint: `SHA256:${'A'.repeat(43)}` });
  await assert.rejects(other.ask('apps'), (e) => e.status === 503 && /identity/.test(e.message));
  assert.deepEqual(await link.ask('apps'), {});
});

test('it connects again after the connection drops', async (t) => {
  const { link, fake } = await linked(t, () => '{}\n');
  await link.ask('apps');
  for (const c of fake.state.connections) c.end();
  await new Promise((done) => setTimeout(done, 30));
  assert.deepEqual(await link.ask('apps'), {});
});

test('follow resumes from the last event after the connection drops', async (t) => {
  let ended = false;
  const { link, fake } = await linked(t, (command, _input, channel, state) => {
    if (command.startsWith('status')) return `${JSON.stringify({ outcome: ended ? 'updated' : null })}\n`;
    if (command === 'follow abcdefghij 1') {
      channel.write(event(1) + event(2) + '{"n": 3, "ki');
      setTimeout(() => { for (const c of state.connections) c.end(); }, 20);
      return null;
    }
    ended = true;
    return event(3) + event(4, 'end');
  });
  const got = [];
  const last = await link.follow('abcdefghij', 1, (e) => got.push(e.n));
  assert.deepEqual([got, last.outcome], [[1, 2, 3, 4], 'updated']);
  assert.ok(fake.state.commands.includes('follow abcdefghij 3'));
});

test('a stream that ends without an outcome does not count as the end', async (t) => {
  let asked = 0;
  const { link } = await linked(t, (command) => {
    if (command.startsWith('status')) return `${JSON.stringify({ outcome: ++asked < 3 ? null : 'rolled-back' })}\n`;
    return asked === 1 ? event(1) : '';
  });
  assert.equal((await link.follow('abcdefghij', 1, () => {})).outcome, 'rolled-back');
  assert.equal(asked, 3);
});

test('install sends the program, checks the new key and forgets the password', async (t) => {
  const sent = {};
  const fake = await fakeSsh(t, {
    password: 'root-password',
    command: (command, input, _channel, state) => {
      if (command.startsWith('sh -c')) {
        sent.archive = input.length;
        state.allowed = /ssh-ed25519 \S+/.exec(command)[0];
        return 'Installed\n{"token": "oci-console@pve!console=abc"}\n';
      }
      return '{"apps": []}\n';
    },
  });
  const steps = [];
  const made = await install({ host: '127.0.0.1', port: fake.port, password: 'root-password', fingerprint: fake.fingerprint, onStep: (s) => steps.push(s) });
  assert.ok(sent.archive > 10000);
  assert.equal(made.token, 'oci-console@pve!console=abc');
  assert.equal(fake.state.commands.at(-1), 'apps');
  assert.ok(!JSON.stringify([made, steps, fake.state.commands]).includes('root-password'));
  assert.ok(!JSON.stringify([steps, fake.state.commands]).includes('=abc'));
  const link = makeHostLink({ host: '127.0.0.1', port: fake.port, key: made.key, fingerprint: fake.fingerprint });
  t.after(() => link.close());
  assert.deepEqual(await link.ask('apps'), { apps: [] });
  await assert.rejects(install({ host: '127.0.0.1', port: fake.port, password: 'no', fingerprint: fake.fingerprint }), (e) => e.status === 400 && /password/.test(e.message));
});

test('a failed install shows what the host said', async (t) => {
  const fake = await fakeSsh(t, { password: 'x', command: () => 'Missing: skopeo. "error"\n' });
  await assert.rejects(install({ host: '127.0.0.1', port: fake.port, password: 'x', fingerprint: fake.fingerprint }), /Missing: skopeo/);
});

test('a broken key from the library is never used', () => {
  const good = newKey();
  const keys = [{ private: good.private.replace(/.{12}\n/, '\n'), public: good.public }, good];
  assert.equal(newKey(() => keys.shift()), good);
});
