import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MANUAL_UPDATE_CMD, NUCLEUS_IMAGE, RESTART_TIMEOUT_MS, canSelfUpdate, checkAllSummary,
  decideRestartStep, dockerLogsCommand, formatProgramState, isNucleusUpdateRow, isSelfUpdateTarget,
  parseNotes, readSelfRestart, restartTargetUrl, safeExternalUrl, selfUpdateRoute, writeSelfRestart,
} from '../src/lib/version.js';

test('canSelfUpdate allows only the official Nucleus image', () => {
  assert.equal(canSelfUpdate({ image: NUCLEUS_IMAGE }), true);
  assert.equal(canSelfUpdate({ image: 'localhost/oci-console' }), false);
  assert.equal(canSelfUpdate({ image: 'ghcr.io/other/nucleus' }), false);
  assert.equal(canSelfUpdate(null), false);
});

test('parseNotes parses plain markdown text safely without HTML', () => {
  const blocks = parseNotes('## Highlights\r\n- Faster updates\n* Better recovery\n\nPlain line with <script>alert(1)</script>');
  assert.deepEqual(blocks, [
    { kind: 'heading', text: 'Highlights' },
    { kind: 'list', items: ['Faster updates', 'Better recovery'] },
    { kind: 'text', text: 'Plain line with <script>alert(1)</script>' },
  ]);
  assert.deepEqual(parseNotes(''), []);
  assert.deepEqual(parseNotes(null), []);
});

test('safeExternalUrl accepts only http and https URLs', () => {
  assert.equal(safeExternalUrl('https://github.com/juniorbarchini-oss/nucleus'), 'https://github.com/juniorbarchini-oss/nucleus');
  assert.equal(safeExternalUrl('http://example.com/a'), 'http://example.com/a');
  assert.equal(safeExternalUrl('javascript:alert(1)'), null);
  assert.equal(safeExternalUrl('data:text/html,hi'), null);
  assert.equal(safeExternalUrl(''), null);
});

test('formatProgramState maps all server states cleanly', () => {
  assert.equal(formatProgramState(null), null);
  assert.deepEqual(formatProgramState({ version: '1.0.0', state: 'current', error: null }), {
    version: '1.0.0', state: 'current', label: 'Up to date', tone: 'good', error: null,
  });
  assert.equal(formatProgramState({ version: '1.0.0', state: 'waiting', error: null }).tone, 'info');
  assert.equal(formatProgramState({ version: '1.0.0', state: 'updating', error: null }).tone, 'accent');
  assert.deepEqual(formatProgramState({ version: '0.9.9', state: 'failed', error: 'Boom' }), {
    version: '0.9.9', state: 'failed', label: 'Update failed', tone: 'bad', error: 'Boom',
  });
  assert.equal(formatProgramState({ version: null, state: 'by-hand', error: 'Too old' }).tone, 'warn');
});

test('isSelfUpdateTarget matches via version.self or overview docker self flag', () => {
  const version = { self: { host: 'edge', name: 'oci-console', image: NUCLEUS_IMAGE, tag: '1.0.0', ready: true } };
  const overview = { docker: [{ host: 'edge', name: 'oci-console', self: true }] };
  assert.equal(isSelfUpdateTarget({ app: { host: 'edge', name: 'oci-console' } }, overview, version), true);
  assert.equal(isSelfUpdateTarget({ app: { host: 'edge', name: 'other' }, containers: ['other', 'oci-console'] }, overview, version), true);
  assert.equal(isSelfUpdateTarget({ app: { host: 'media', name: 'oci-console' } }, overview, version), false);
  assert.equal(isSelfUpdateTarget({ app: { host: 'edge', name: 'pihole' } }, overview, null), false);
  assert.equal(isSelfUpdateTarget({ app: { host: 'edge', name: 'oci-console' } }, overview, null), true);
  assert.equal(isSelfUpdateTarget({ vmid: 101 }, overview, version), false);
});

test('restart decisions, timeout, logs command, and storage roundtrip', () => {
  assert.equal(decideRestartStep({ startedAt: 0, now: 1000, healthy: false }), 'wait');
  assert.equal(decideRestartStep({ startedAt: 0, now: 1000, healthy: true }), 'reload');
  assert.equal(decideRestartStep({ startedAt: 0, now: RESTART_TIMEOUT_MS, healthy: false }), 'timeout');
  assert.equal(decideRestartStep({ startedAt: 0, now: RESTART_TIMEOUT_MS + 1000, healthy: true }), 'reload');

  assert.equal(dockerLogsCommand('oci-console'), 'docker logs oci-console');
  assert.equal(dockerLogsCommand('bad name; rm -rf /'), 'docker logs nucleus');
  assert.equal(dockerLogsCommand(''), 'docker logs nucleus');
  assert.equal(restartTargetUrl('abc123'), '/operations/abc123');
  assert.equal(MANUAL_UPDATE_CMD, 'docker compose pull && docker compose up -d');

  const map = new Map();
  const fakeStorage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, v),
    removeItem: (k) => map.delete(k),
  };
  const saved = { opId: 'op1', host: 'edge', name: 'nucleus', fromVersion: '1.0.0', startedAt: 1234, restarting: true };
  writeSelfRestart(fakeStorage, saved);
  assert.deepEqual(readSelfRestart(fakeStorage), saved);
  writeSelfRestart(fakeStorage, null);
  assert.equal(readSelfRestart(fakeStorage), null);
});

test('Check all speaks of the apps and of Nucleus, and one failure does not hide the other', () => {
  const done = (value) => ({ status: 'fulfilled', value });
  const broken = { status: 'rejected', reason: new Error('No answer.') };
  const same = done({ available: false, latest: '1.0.5', error: null });
  const newer = done({ available: true, latest: '1.0.6', error: null });
  assert.deepEqual(checkAllSummary(done({ checked: [] }), same), { text: 'Checked all servers and Nucleus for updates.', tone: 'good' });
  assert.deepEqual(checkAllSummary(done({ checked: [{ error: null }] }), newer), { text: 'Checked all servers and Nucleus for updates. Nucleus 1.0.6 is available.', tone: 'good' });
  assert.deepEqual(checkAllSummary(done({ checked: [{ error: 'busy' }] }), newer), { text: 'Checked with 1 warning(s). Nucleus 1.0.6 is available.', tone: 'warn' });
  assert.deepEqual(checkAllSummary(done({ checked: [] }), broken), { text: 'Checked all servers for updates. Nucleus itself could not be checked.', tone: 'warn' });
  assert.deepEqual(checkAllSummary(done({ checked: [] }), done({ error: 'GitHub is busy.' })), { text: 'Checked all servers for updates. Nucleus itself could not be checked.', tone: 'warn' });
  assert.deepEqual(checkAllSummary(broken, newer), { text: 'The apps could not be checked: No answer. Nucleus 1.0.6 is available.', tone: 'bad' });
});

test('selfUpdateRoute and isNucleusUpdateRow stay consistent with version availability', () => {
  const ready = { available: true, latest: '1.0.6', self: { host: 'edge host', name: 'nucleus_app', ready: true } };
  assert.equal(selfUpdateRoute(ready), '/docker/edge%20host/nucleus_app/review?tag=1.0.6');
  assert.equal(selfUpdateRoute({ available: true, latest: '1.0.6', self: null }), null);
  assert.equal(selfUpdateRoute({ available: false, latest: null, self: { host: 'edge', name: 'nucleus' } }), null);

  assert.equal(isNucleusUpdateRow({ self: true, update: { tag: '1.0.6' } }, ready), true);
  assert.equal(isNucleusUpdateRow({ self: true, update: { tag: '1.0.7' } }, ready), false);
  assert.equal(isNucleusUpdateRow({ self: false, update: { tag: '1.0.6' } }, ready), false);
  assert.equal(isNucleusUpdateRow({ self: true, update: { tag: '1.0.6' } }, { available: false, latest: '1.0.6' }), false);
  assert.equal(isNucleusUpdateRow({ self: true, update: { tag: '1.0.6' } }, null), false);
});
