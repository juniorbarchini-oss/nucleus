import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addressOf, buildPayload, changeHealth, comparisonOf, differencesOf, digestToCompare, EMPTY, hasAnswerFor, imageChoices, imageToSearch, importLabel, isFindingOut, isFound, isHealthValid, isSuggested, parseImageName, reduce, summarize, versionChoices, whatIsMissing,
} from '../src/lib/import-form.js';

const APP = 'docker.io/org/app';
const OTHER = 'ghcr.io/other/app';
const CERTAIN = {
  vmid: 131, name: 'app', running: true, images: [APP, OTHER], image: APP, tags: ['1.38.0', '1.37.5'], tag: '1.37.5', suggested: true,
  digest: 'sha256:aa', differences: [], problem: null, health: { type: 'http', url: 'http://192.0.2.9:3001/' }, backup_storage: 'pbs', stage_storage: 'hdd2',
};
const UNKNOWN_VERSION = { ...CERTAIN, tag: null, suggested: false, digest: null, health: { type: 'running' } };
const NOTHING = { ...UNKNOWN_VERSION, images: [], image: null, tags: [] };

const run = (actions, from = EMPTY) => actions.reduce(reduce, from);
const asked = (id, image = null, tag = null) => ({ type: 'ask', id, image, tag });
const answered = (id, answer) => ({ type: 'answer', id, answer });
const result = (changed = 0, names = [], extra = 0, others = []) => ({ files: 9, changed, names, extra, extra_names: others });
const compared = (digest, ...found) => [{ type: 'compare', id: digest, digest }, { type: 'compared', id: digest, answer: result(...found) }];
const first = (answer) => run([asked(1), answered(1, answer), ...(answer.digest ? compared(answer.digest) : [])]);

test('a proven version comes preselected and ready to import', () => {
  const state = first(CERTAIN);
  assert.equal(isSuggested(state), true);
  assert.equal(whatIsMissing(state), null);
  assert.deepEqual(buildPayload(state), {
    image: APP, tag: '1.37.5', digest: 'sha256:aa', backup_storage: 'pbs', stage_storage: 'hdd2', health: { type: 'http', url: 'http://192.0.2.9:3001/' },
  });
});

test('an unknown version is never preselected', () => {
  for (const answer of [UNKNOWN_VERSION, { ...UNKNOWN_VERSION, tag: '1.38.0', digest: 'sha256:bb' }]) {
    const state = first(answer);
    assert.equal(state.tag, null);
    assert.equal(whatIsMissing(state), 'Choose the installed version.');
    assert.equal(buildPayload(state), null);
  }
});

test('an unrecognized container leaves both ways open and chooses none', () => {
  const state = first(NOTHING);
  assert.equal(state.choice, '');
  assert.equal(buildPayload(state), null);
  const manageOnly = reduce(state, { type: 'manage-only' });
  assert.deepEqual(buildPayload(manageOnly), { image: null, backup_storage: 'pbs', health: { type: 'running' } });
});

test('choosing a version waits for its own answer', () => {
  const waiting = run([asked(2, APP, '1.38.0')], first(CERTAIN));
  assert.equal(whatIsMissing(waiting), 'Checking version 1.38.0…');
  assert.equal(buildPayload(waiting), null);
  assert.deepEqual(waiting.tags, CERTAIN.tags);
  const done = run([answered(2, { ...CERTAIN, images: [], tag: '1.38.0', suggested: false, digest: 'sha256:cc', differences: ['Other command.'] }), ...compared('sha256:cc')], waiting);
  assert.equal(buildPayload(done).digest, 'sha256:cc');
  assert.deepEqual(differencesOf(done), ['Other command.']);
  assert.deepEqual(done.images, [APP, OTHER]);
  assert.equal(isSuggested(done), false);
});

test('picking the detected version again keeps it as detected', () => {
  const state = run([asked(2, APP, '1.37.5'), answered(2, { ...CERTAIN, images: [], suggested: false })], first(CERTAIN));
  assert.equal(isSuggested(state), true);
});

test('late answers and failures change nothing', () => {
  const newer = run([asked(2, APP, '1.38.0'), asked(3, OTHER)], first(CERTAIN));
  assert.equal(reduce(newer, answered(2, CERTAIN)), newer);
  assert.equal(reduce(newer, { type: 'fail', id: 2, message: 'late' }), newer);
  for (const type of ['manage-only', 'search']) {
    const left = reduce(newer, { type });
    assert.equal(reduce(left, answered(3, CERTAIN)), left);
  }
});

test('another image drops the version and the versions of the earlier one', () => {
  const state = reduce(first(CERTAIN), asked(2, OTHER));
  assert.equal(state.tag, null);
  assert.deepEqual(state.tags, []);
  assert.equal(hasAnswerFor(state, APP), false);
});

test('without a digest it cannot be imported, except as manage only', () => {
  const state = first({ ...CERTAIN, digest: null });
  assert.equal(whatIsMissing(state), 'This version could not be checked.');
  assert.deepEqual(Object.keys(buildPayload(reduce(state, { type: 'manage-only' }))), ['image', 'backup_storage', 'health']);
});

test('coming back from manage only uses the answer at hand', () => {
  const away = reduce(first(CERTAIN), { type: 'manage-only' });
  assert.equal(hasAnswerFor(away, APP), true);
  assert.equal(buildPayload(reduce(away, { type: 'back' })).tag, '1.37.5');
});

test('a failed first question still allows manage only, asking for the storage', () => {
  const failed = run([asked(1), { type: 'fail', id: 1, message: 'No server.' }]);
  assert.equal(failed.error, 'No server.');
  const state = reduce(failed, { type: 'manage-only' });
  assert.equal(state.moreOpen, true);
  assert.equal(whatIsMissing(state), 'Choose a backup storage.');
  assert.deepEqual(buildPayload(reduce(state, { type: 'backup', value: 'pbs' })), { image: null, backup_storage: 'pbs', health: { type: 'running' } });
});

test('a missing storage opens the options and is required', () => {
  const state = first({ ...CERTAIN, stage_storage: null });
  assert.equal(state.moreOpen, true);
  assert.equal(whatIsMissing(state), 'Choose a stage storage.');
  assert.equal(whatIsMissing(reduce(state, { type: 'manage-only' })), null);
  assert.equal(first(CERTAIN).moreOpen, false);
});

test('what the person changed survives the next answer; the rest follows it', () => {
  const state = run([{ type: 'backup', value: 'ssd2' }, asked(2, APP, '1.38.0'), answered(2, { ...CERTAIN, tag: '1.38.0', health: { type: 'running' } })], first(CERTAIN));
  assert.equal(state.backup, 'ssd2');
  assert.equal(state.stage, 'hdd2');
  assert.deepEqual(state.health, { type: 'running' });
});

test('only the first question hides the form', () => {
  assert.equal(isFindingOut(run([asked(1)])), true);
  assert.equal(isFindingOut(run([asked(1, APP)])), false);
});

test('the health check can be edited piece by piece', () => {
  const http = { type: 'http', url: 'https://192.0.2.9:8443/alive', expect: 204 };
  assert.deepEqual(changeHealth(http, { path: 'ok' }, ''), { type: 'http', url: 'https://192.0.2.9:8443/ok', expect: 204 });
  assert.deepEqual(changeHealth(http, { type: 'tcp' }, ''), { type: 'tcp', host: '192.0.2.9', port: 8443 });
  assert.deepEqual(changeHealth({ type: 'running' }, { type: 'http' }, '192.0.2.7'), { type: 'http', url: 'http://192.0.2.7:80/' });
  assert.deepEqual(changeHealth({ type: 'running' }, { type: 'http' }, ''), { type: 'running' });
  assert.equal(isHealthValid(changeHealth(http, { port: '' }, '')), false);
  assert.equal(isHealthValid({ type: 'tcp', host: '192.0.2.9', port: 70000 }), false);
  assert.equal(isHealthValid({ type: 'http', url: 'http://192.0.2.9/' }), true);
  assert.equal(addressOf('192.0.2.7/24'), '192.0.2.7');
  assert.equal(addressOf(null), '');
});

test('the summary says what will be used', () => {
  assert.equal(summarize(first(CERTAIN)), 'Backups: pbs · Stage: hdd2 · Health check: http://192.0.2.9:3001/');
  assert.equal(summarize(reduce(first(NOTHING), { type: 'manage-only' })), 'Backups: pbs · Health check: running only');
});

test('versions are filtered, limited, and one outside the list can be typed', () => {
  const tags = Array.from({ length: 250 }, (_, i) => `1.${250 - i}`);
  assert.equal(versionChoices(tags, '').items.length, 100);
  assert.equal(versionChoices(tags, '').hidden, 150);
  assert.equal(versionChoices(tags, '').items.some((i) => i.exact), false);
  const exact = versionChoices(tags, '1.2').items;
  assert.deepEqual([exact[0].key, exact[0].exact], ['1.2', true]);
  const typed = versionChoices(tags, '9.9').items;
  assert.deepEqual([typed.length, typed[0].key, typed[0].exact], [1, '9.9', false]);
  assert.deepEqual(versionChoices(tags, 'not valid!').items, []);
});

test('a full image name can be typed, with or without its version', () => {
  assert.deepEqual(parseImageName('ghcr.io/org/app'), { image: 'ghcr.io/org/app', tag: null });
  assert.deepEqual(parseImageName('org/app:1.2'), { image: 'docker.io/org/app', tag: '1.2' });
  assert.deepEqual(parseImageName('docker.io/nginx'), { image: 'docker.io/library/nginx', tag: null });
  assert.deepEqual(parseImageName('reg.lan:5000/app'), { image: 'reg.lan:5000/app', tag: null });
  for (const wrong of ['nginx', 'org/', 'Org/App', 'org/app@sha256:aa', '']) assert.equal(parseImageName(wrong), null);
});

test('search results only show for the text they answer', () => {
  const found = { text: 'app', images: [{ name: APP, description: 'An app', official: false }] };
  assert.deepEqual(imageChoices('app ', found).items.map((i) => i.value), [{ image: APP, tag: null }]);
  assert.deepEqual(imageChoices('apps', found), { items: [], error: '', note: 'Searching Docker Hub…' });
  assert.equal(imageChoices('org/app', { text: 'org/app', images: found.images }).items.length, 1);
  assert.equal(imageChoices('ghcr.io/a/b', { text: 'ghcr.io/a/b', error: 'Down.' }).items[0].value.image, 'ghcr.io/a/b');
  assert.equal(imageChoices('ghcr.io/a/b', { text: 'ghcr.io/a/b', error: 'Down.' }).error, 'Down.');
});

test('the button says the version that is going to be sent', () => {
  const state = first(CERTAIN);
  assert.equal(importLabel(state), `Import as ${buildPayload(state).tag}`);
  assert.equal(importLabel(run([{ type: 'manage-only' }], state)), 'Import');
});

test('the files are compared before it can be imported', () => {
  const state = run([asked(1), answered(1, CERTAIN)]);
  assert.equal(digestToCompare(state), 'sha256:aa');
  assert.deepEqual([comparisonOf(state).status, whatIsMissing(state)], ['waiting', 'Comparing its files with 1.37.5…']);
  assert.equal(whatIsMissing(run(compared('sha256:aa'), state)), null);
  assert.equal(digestToCompare(run([asked(2, APP, '1.38.0')], state)), null);
  assert.equal(digestToCompare(reduce(state, { type: 'manage-only' })), null);
});

test('files of another version need the person to confirm, and another version asks again', () => {
  const state = run([asked(1), answered(1, CERTAIN), ...compared('sha256:aa', 3, ['/app'])]);
  assert.deepEqual(comparisonOf(state), { status: 'different', files: 9, changed: 3, extra: 0, names: ['/app'] });
  assert.equal(buildPayload(state), null);
  const sure = reduce(state, { type: 'sure', value: true });
  assert.equal(buildPayload(sure).tag, '1.37.5');
  const other = run([asked(2, APP, '1.38.0'), answered(2, { ...CERTAIN, tag: '1.38.0', digest: 'sha256:bb' }), ...compared('sha256:bb', 1, ['/b'])], sure);
  assert.equal(buildPayload(other), null);
});

test('files that the version does not have also need the person to confirm', () => {
  const state = run([asked(1), answered(1, CERTAIN), ...compared('sha256:aa', 0, [], 1, ['/new'])]);
  assert.deepEqual([comparisonOf(state).status, comparisonOf(state).names, buildPayload(state)], ['different', ['/new'], null]);
});

test('only the last comparison counts, also when it is of the same version', () => {
  const back = [{ type: 'manage-only' }, { type: 'back' }, { type: 'compare', id: 2, digest: 'sha256:aa' }];
  const state = run([asked(1), answered(1, CERTAIN), { type: 'compare', id: 1, digest: 'sha256:aa' }, ...back]);
  assert.equal(reduce(state, { type: 'compared', id: 1, answer: result() }), state);
  assert.equal(reduce(state, { type: 'not-compared', id: 1, message: 'Cancelled.' }), state);
  assert.equal(buildPayload(reduce(state, { type: 'compared', id: 2, answer: result(1, ['/app']) })), null);
});

test('one that failed needs the person to confirm', () => {
  const failed = run([asked(1), answered(1, CERTAIN), { type: 'compare', id: 1, digest: 'sha256:aa' }, { type: 'not-compared', id: 1, message: 'Too big.' }]);
  assert.deepEqual([comparisonOf(failed), whatIsMissing(failed)], [{ status: 'failed', message: 'Too big.' }, 'Choose the installed version, or confirm this one.']);
  assert.equal(whatIsMissing(reduce(failed, { type: 'sure', value: true })), null);
});

test('an answer of an older host program is not taken as a comparison', () => {
  const start = run([asked(1), answered(1, CERTAIN), { type: 'compare', id: 1, digest: 'sha256:aa' }]);
  for (const answer of [{ files: 9, changed: 0, names: [] }, {}, null]) {
    const state = reduce(start, { type: 'compared', id: 1, answer });
    assert.equal(comparisonOf(state).status, 'failed');
    assert.match(comparisonOf(state).message, /older/);
    assert.equal(whatIsMissing(reduce(state, { type: 'manage-only' })), null);
  }
});

test('an unknown version is searched by its files, and the one found is ready to import', () => {
  const start = first(UNKNOWN_VERSION);
  assert.equal(imageToSearch(start), APP);
  const searching = reduce(start, { type: 'find', id: 1 });
  assert.equal(whatIsMissing(searching), 'Finding out its version…');
  const answer = { tag: '1.37.5', digest: 'sha256:aa', ...result() };
  const found = run([{ type: 'found', id: 1, answer }, asked(2, APP, '1.37.5'), answered(2, { ...CERTAIN, suggested: false }), ...compared('sha256:aa')], searching);
  assert.deepEqual([isFound(found), isSuggested(found), buildPayload(found).tag, imageToSearch(found)], [true, false, '1.37.5', null]);
  const other = run([asked(3, APP, '1.38.0'), answered(3, { ...CERTAIN, tag: '1.38.0', digest: 'sha256:bb' }), ...compared('sha256:bb', 1, ['/app'])], found);
  assert.equal(isFound(other), false);
  assert.equal(imageToSearch(reduce(other, { type: 'another' })), APP);
});

test('a search that finds nothing or fails leaves the choice to the person', () => {
  const searching = reduce(first(UNKNOWN_VERSION), { type: 'find', id: 1 });
  for (const end of [{ type: 'found', id: 1, answer: { tag: null, digest: null } }, { type: 'not-found', id: 1, message: 'Too long.' }]) {
    const state = reduce(searching, end);
    assert.deepEqual([state.tag, whatIsMissing(state)], [null, 'Choose the installed version.']);
  }
});

test('choosing during the search drops it', () => {
  const searching = reduce(first(UNKNOWN_VERSION), { type: 'find', id: 1 });
  const late = { type: 'found', id: 1, answer: { tag: '1.37.5', digest: 'sha256:aa', ...result() } };
  for (const action of [asked(2, APP, '1.38.0'), { type: 'manage-only' }, { type: 'search' }]) {
    const state = reduce(searching, action);
    assert.equal(reduce(state, late), state);
  }
  assert.equal(imageToSearch(first(CERTAIN)), null);
  assert.equal(imageToSearch(first(NOTHING)), null);
});

test('a verified archive fills the form without a second comparison', () => {
  const state = run([asked(1), answered(1, { ...CERTAIN, suggestion_source: 'archive', comparison: result() })]);
  assert.equal(comparisonOf(state).status, 'same');
  assert.equal(importLabel(state), 'Import as 1.37.5');
  assert.equal(buildPayload(state).digest, CERTAIN.digest);
  assert.equal(buildPayload(reduce(state, asked(2, OTHER))), null);
});
