import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MANUAL_UPDATE_CMD, NUCLEUS_IMAGE, RESTART_TIMEOUT_MS, canSelfUpdate, checkAllSummary,
  decideRestartStep, describeNucleusUpdate, dockerLogsCommand, formatProgramState,
  isNucleusUpdateRow, isSelfUpdateTarget, parseNotes, readSelfRestart, restartTargetUrl,
  safeExternalUrl, selfUpdateRoute, updatesEmptyCopy, writeSelfRestart,
} from '../src/lib/version.js';
import { byHand, canUpdate } from '../src/lib/hosts.js';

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

  const matchingApp = { kind: 'docker', host: 'edge host', name: 'nucleus_app', image: NUCLEUS_IMAGE, self: true, update: { tag: '1.0.6' } };
  assert.equal(isNucleusUpdateRow(matchingApp, ready, { byHand, canUpdate }), true);
  assert.equal(isNucleusUpdateRow({ ...matchingApp, host: 'other' }, ready, { byHand, canUpdate }), false);
  assert.equal(isNucleusUpdateRow({ ...matchingApp, name: 'other' }, ready, { byHand, canUpdate }), false);
  assert.equal(isNucleusUpdateRow({ ...matchingApp, update: { tag: '1.0.7' } }, ready, { byHand, canUpdate }), false);
  assert.equal(isNucleusUpdateRow({ ...matchingApp, self: false }, ready, { byHand, canUpdate }), false);
  assert.equal(isNucleusUpdateRow(matchingApp, { ...ready, available: false }, { byHand, canUpdate }), false);
  assert.equal(isNucleusUpdateRow(matchingApp, { ...ready, self: null }, { byHand, canUpdate }), false);
  assert.equal(isNucleusUpdateRow(matchingApp, { ...ready, self: { ...ready.self, ready: false } }, { byHand, canUpdate }), false);
  assert.equal(isNucleusUpdateRow(matchingApp, null, { byHand, canUpdate }), false);
  assert.equal(isNucleusUpdateRow(matchingApp, ready, { isAdmin: false, byHand, canUpdate }), false);
});

test('describeNucleusUpdate keeps blocked, manual, busy, and non-official self updates visible', () => {
  const baseVersion = {
    current: '1.0.5',
    latest: '1.0.6',
    checkedAt: '2026-12-31T15:00:00Z',
    available: true,
    error: null,
    self: { host: 'edge', name: 'nucleus', ready: true },
  };
  const blockedApp = {
    kind: 'docker',
    host: 'edge',
    name: 'nucleus',
    image: NUCLEUS_IMAGE,
    self: true,
    update: { tag: '1.0.6', blocked: [{ code: 'by-hand', message: 'Compose lives on another host' }] },
  };

  // Blocked update: no button, reason exposed, row NOT hidden.
  const blocked = describeNucleusUpdate({ version: baseVersion, overview: { docker: [blockedApp] }, isAdmin: true, byHand, canUpdate });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.action, 'blocked');
  assert.equal(blocked.updateHref, null);
  assert.deepEqual(blocked.blockedReasons, ['Compose lives on another host']);
  assert.equal(blocked.hidesRow(blockedApp), false);

  // self: null in version payload: manual instructions, row NOT hidden.
  const noSelf = describeNucleusUpdate({
    version: { ...baseVersion, self: null },
    overview: { docker: [{ ...blockedApp, update: { tag: '1.0.6', blocked: [] } }] },
    isAdmin: true,
    byHand,
    canUpdate,
  });
  assert.equal(noSelf.action, 'manual');
  assert.equal(noSelf.hidesRow(blockedApp), false);

  // Non-official image (canUpdate false): manual instructions, row NOT hidden.
  const customImg = { kind: 'docker', host: 'edge', name: 'nucleus', image: 'localhost/oci-console', self: true, update: { tag: '1.0.6' } };
  const manual = describeNucleusUpdate({ version: baseVersion, overview: { docker: [customImg] }, isAdmin: true, byHand, canUpdate });
  assert.equal(manual.action, 'manual');
  assert.equal(manual.hidesRow(customImg), false);

  // Active operation: busy, no button, row NOT hidden.
  const busyApp = { kind: 'docker', host: 'edge', name: 'nucleus', image: NUCLEUS_IMAGE, self: true, update: { tag: '1.0.6' }, operation: { id: 'op1' } };
  const busy = describeNucleusUpdate({ version: baseVersion, overview: { docker: [busyApp] }, isAdmin: true, byHand, canUpdate });
  assert.equal(busy.action, 'busy');
  assert.equal(busy.updateHref, null);
  assert.equal(busy.hidesRow(busyApp), false);

  // Ready & unblocked self-update for admin: button enabled, exact row hidden.
  const readyApp = { kind: 'docker', host: 'edge', name: 'nucleus', image: NUCLEUS_IMAGE, self: true, update: { tag: '1.0.6' } };
  const ready = describeNucleusUpdate({ version: baseVersion, overview: { docker: [readyApp] }, isAdmin: true, byHand, canUpdate });
  assert.equal(ready.status, 'available');
  assert.equal(ready.action, 'update');
  assert.equal(ready.updateHref, '/docker/edge/nucleus/review?tag=1.0.6');
  assert.equal(ready.hidesRow(readyApp), true);
  assert.equal(ready.hidesRow({ ...readyApp, host: 'other' }), false);

  // Viewer sees available update without update button and does not hide row.
  const viewer = describeNucleusUpdate({ version: baseVersion, overview: { docker: [readyApp] }, isAdmin: false, byHand, canUpdate });
  assert.equal(viewer.action, 'viewer-available');
  assert.equal(viewer.updateHref, null);
  assert.equal(viewer.hidesRow(readyApp), false);
});

test('describeNucleusUpdate and updatesEmptyCopy never claim up to date when unchecked, keep cached version + error, and hide Check all from viewers', () => {
  const nullPanel = describeNucleusUpdate({ version: null, isAdmin: true });
  assert.equal(nullPanel.status, 'unchecked');
  assert.notEqual(updatesEmptyCopy(nullPanel, true).title, 'Everything is up to date');
  assert.match(updatesEmptyCopy(nullPanel, true).message, /Check all/);
  assert.doesNotMatch(updatesEmptyCopy(nullPanel, false).message, /Check all/);

  const initial = describeNucleusUpdate({
    version: { current: '1.0.5', latest: null, checkedAt: null, available: false, error: null },
    isAdmin: false,
  });
  assert.equal(initial.status, 'unchecked');
  assert.notEqual(updatesEmptyCopy(initial, false).title, 'Everything is up to date');
  assert.doesNotMatch(updatesEmptyCopy(initial, false).message, /Check all/);

  const checked = describeNucleusUpdate({
    version: { current: '1.0.5', latest: '1.0.5', checkedAt: '2026-12-31T15:00:00Z', available: false, error: null },
    isAdmin: true,
  });
  assert.equal(checked.status, 'current');
  assert.equal(updatesEmptyCopy(checked, true).title, 'Everything is up to date');

  // Cached version + error: both remain visible!
  const cachedErr = describeNucleusUpdate({
    version: {
      current: '1.0.5',
      latest: '1.0.6',
      checkedAt: '2026-12-31T15:00:00Z',
      available: true,
      error: 'GitHub failed',
      self: { host: 'edge', name: 'nucleus', ready: true },
    },
    isAdmin: true,
  });
  assert.equal(cachedErr.status, 'available');
  assert.equal(cachedErr.latest, '1.0.6');
  assert.equal(cachedErr.error, 'GitHub failed');
  assert.match(updatesEmptyCopy(cachedErr, true).message, /1\.0\.6/);
  assert.match(updatesEmptyCopy(cachedErr, true).message, /GitHub failed/);

  // Failed without cached version: viewer is NOT told to use Check all.
  const failed = describeNucleusUpdate({
    version: { current: '1.0.5', latest: null, checkedAt: null, available: false, error: 'GitHub failed' },
    isAdmin: false,
  });
  assert.equal(failed.status, 'failed');
  assert.doesNotMatch(updatesEmptyCopy(failed, false).message, /Check all/);
  assert.match(updatesEmptyCopy(failed, true).message, /Check all/);
});

test('the panel offers the update before the Docker check has seen that version', () => {
  const version = { current: '1.0.5', latest: '1.0.6', available: true, error: null, checkedAt: '2026-12-31T12:00:00Z', self: { host: 'edge', name: 'nucleus', image: NUCLEUS_IMAGE, ready: true } };
  const app = { kind: 'docker', host: 'edge', name: 'nucleus', image: NUCLEUS_IMAGE, self: true, update: null };
  for (const update of [null, { tag: '1.0.5' }]) {
    const panel = describeNucleusUpdate({ version, overview: { docker: [{ ...app, update }] }, isAdmin: true, byHand, canUpdate });
    assert.equal(panel.action, 'update');
    assert.equal(panel.updateHref, '/docker/edge/nucleus/review?tag=1.0.6');
    assert.equal(panel.hidesRow({ ...app, update }), false);
  }
  const running = describeNucleusUpdate({ version, overview: { docker: [{ ...app, operation: { kind: 'rollback', id: 'op1' } }] }, isAdmin: true, byHand, canUpdate });
  assert.equal(running.action, 'busy');
});
