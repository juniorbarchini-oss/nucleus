import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { unpacking } from '../docker/package.js';
import { linkedDocker } from './fake-docker.js';
import { folder } from './helper.js';

const event = (n) => `${JSON.stringify({ n, kind: 'line', text: `${n}` })}\n`;

test('the program arrives whole and private, once', async (t) => {
  const { command, archive, run } = await unpacking();
  assert.match(run.at(-1), /^\/run\/oci-console\/[0-9a-f]{64}\/run\.py$/);
  const to = path.join(folder(t), 'console', 'abc');
  const unpack = (input) => spawnSync(command[0], [...command.slice(1, -2), to, command.at(-1)], { input, encoding: 'utf8' });
  for (const cut of [0, 1024, 2000, archive.length - 512]) assert.notEqual(unpack(archive.subarray(0, cut)).status, 0);
  assert.deepEqual(fs.readdirSync(path.dirname(to)), [], 'half a program is no program');
  for (let i = 0; i < 2; i += 1) assert.deepEqual([unpack(archive).status, unpack(archive).stderr], [0, '']);
  assert.deepEqual(fs.readdirSync(path.dirname(to)), ['abc']);
  assert.equal(fs.statSync(to).mode & 0o777, 0o700);
  const files = fs.readdirSync(to, { recursive: true }).sort();
  assert.ok(files.includes('oci_docker/review.py') && files.includes('run.py'));
  assert.ok(!files.some((f) => /test|cache|venv/.test(f)));
});

test('ask sends the program once per connection, and quotes what it asks', async (t) => {
  let answer = '{"a": 1}\n';
  const { link, ssh } = await linkedDocker(t, {}, { commands: (text) => (text.startsWith("'sh'") ? '' : answer) });
  assert.deepEqual(await Promise.all([link.ask('review', ["it's", '1', 'x']), link.ask('review', ['b', '2', 'y'])]), [{ a: 1 }, { a: 1 }]);
  const { run } = await unpacking();
  assert.deepEqual(ssh.state.commands.map((c) => c.slice(0, 4)).sort(), ["'pyt", "'pyt", "'sh'"]);
  assert.ok(ssh.state.commands.includes(`'python3' '-I' '${run.at(-1)}' 'review' 'it'\\''s' '1' 'x'`));
  for (const c of ssh.state.connections) c.end();
  await new Promise((done) => setTimeout(done, 30));
  answer = '{"error": "Another update is running on this host."}\n';
  await assert.rejects(link.ask('review', ['b']), (e) => e.status === 409 && /Another update/.test(e.message));
  assert.equal(ssh.state.commands.filter((c) => c.startsWith("'sh'")).length, 2, 'a new connection may be a new boot');
  answer = 'Traceback SECRET\n';
  await assert.rejects(link.ask('review', ['b']), (e) => e.status === 502 && !e.message.includes('SECRET'));
  await assert.rejects(link.ask('review', ['a b']), (e) => e.status === 400);
});

test('follow goes on after the connection drops', async (t) => {
  let ended = false;
  const { link } = await linkedDocker(t, {}, { commands: (text, _input, channel, state) => {
    if (text.startsWith("'sh'")) return '';
    if (text.includes("'status'")) return `${JSON.stringify({ outcome: ended ? 'updated' : null })}\n`;
    if (text.endsWith("'1'")) {
      channel.write(event(1) + event(2));
      setTimeout(() => { for (const c of state.connections) c.end(); }, 20);
      return null;
    }
    ended = true;
    return event(3);
  } });
  const got = [];
  assert.equal((await link.follow('abcdefghij', 1, (e) => got.push(e.n))).outcome, 'updated');
  assert.deepEqual(got, [1, 2, 3]);
});
