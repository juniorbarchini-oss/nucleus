import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { LOOK, readMachine } from '../docker/machine.js';
import { MACHINE } from './fake-docker.js';

test('how a host is doing, in the words of its own files', () => {
  assert.deepEqual(readMachine(MACHINE), {
    os: 'Debian GNU/Linux 13 (trixie)', cores: 4, uptime: 7261, load: [0.1, 0.2, 0.3], cpu: 0.5, memory: { used: 2000 * 1024, total: 8000 * 1024 },
    storages: [{ name: '/', used: 400, total: 1000 }, { name: '/mnt/my files', used: 100, total: 5000 }],
  });
});

test('what a host does not say is not guessed', () => {
  assert.deepEqual(readMachine('MemTotal: 8000 kB\ncores\nload a b c\n'), { os: null, cores: null, uptime: null, load: null, cpu: null, memory: { used: null, total: 8000 * 1024 }, storages: [] });
  assert.throws(() => readMachine('sh: not found'), (e) => e.status === 502);
});

test('the command works on a real machine', { skip: process.platform !== 'linux' }, async () => {
  const { stdout } = await promisify(execFile)(LOOK[0], LOOK.slice(1));
  const seen = readMachine(stdout);
  assert.ok(seen.memory.used > 0 && seen.memory.used < seen.memory.total);
  assert.ok(seen.cpu >= 0 && seen.cpu <= 1 && seen.cores > 0 && seen.uptime > 0);
});
