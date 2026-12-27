import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Problem } from '../errors.js';
import { VERSION, later, makeProgramCheck, makeVersionCheck } from '../version.js';

const HOUR = 3600e3;
function world(answer, more = {}) {
  const w = { time: 1e12, asked: 0, saved: null, answer };
  const store = { read: () => w.saved, write: (_, value) => { w.saved = value; } };
  w.make = () => makeVersionCheck({ store, current: '1.0.0', now: () => w.time, ask: async () => { w.asked += 1; if (w.answer instanceof Error) throw w.answer; return w.answer; }, ...more });
  w.check = w.make();
  return w;
}
const release = (tag, more = {}) => ({ tag_name: tag, body: '- Something new', html_url: 'javascript:alert(1)', ...more });

test('the console, its pages and the program of the host have the same version', () => {
  const read = (file) => fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
  assert.equal(JSON.parse(read('web/package.json')).version, VERSION);
  assert.equal(/^VERSION = "([^"]+)"/m.exec(read('host/oci_console/__init__.py'))[1], VERSION);
  assert.ok(read('CHANGELOG.md').includes(`## ${VERSION}`), 'the notes of this version are written');
});

test('versions are compared by number, and only plain releases count', () => {
  for (const [a, b] of [['1.0.1', '1.0.0'], ['1.10.0', '1.9.9'], ['2.0.0', '1.99.99'], ['v1.1.0', '1.0.9']]) assert.deepEqual([later(a, b), later(b, a)], [true, false]);
  for (const a of ['1.0.0', '1.1.0-beta', 'latest', '', null, '1.1']) assert.equal(later(a, '1.0.0'), false, String(a));
});

test('a newer release is told with its notes, and the link never comes from the answer', async () => {
  const w = world(release('v1.1.0'));
  assert.deepEqual([w.check.state().available, w.check.state().checkedAt, w.check.state().everyHours], [false, null, 12]);
  await w.check.check();
  const seen = w.check.state();
  assert.deepEqual([seen.current, seen.latest, seen.available, seen.notes, seen.url], ['1.0.0', '1.1.0', true, '- Something new', 'https://github.com/juniorbarchini-oss/nucleus/releases/tag/v1.1.0']);
  assert.equal(w.make().state().latest, '1.1.0', 'known after a restart');
});

test('drafts, betas and no release at all are nothing new', async () => {
  for (const answer of [release('v1.1.0', { draft: true }), release('v1.1.0', { prerelease: true }), release('nightly'), null]) {
    const w = world(answer);
    await w.check.check();
    assert.deepEqual([w.check.state().available, w.check.state().error, w.check.state().checkedAt !== null], [false, null, true]);
  }
});

test('it asks every 12 hours, also after a restart or a failure, and at once when a person wants', async () => {
  const w = world(release('v1.0.0'));
  assert.equal(w.check.due(), true);
  await Promise.all([w.check.check(), w.check.check()]);
  assert.equal(w.asked, 1, 'two at the same time are one');
  assert.equal(w.make().due(), false);
  w.time += 12 * HOUR - 1;
  assert.equal(w.check.due(), false);
  w.time += 1;
  assert.equal(w.check.due(), true);
  w.answer = new Problem(503, 'GitHub is busy. Try again in a few minutes.');
  await w.check.check();
  assert.deepEqual([w.check.due(), w.check.state().error, w.check.state().latest], [false, 'GitHub is busy. Try again in a few minutes.', '1.0.0']);
  w.answer = release('v1.0.1');
  await w.check.check();
  assert.deepEqual([w.check.state().available, w.check.state().error], [true, null]);
  assert.equal(world(null, { enabled: false }).check.due(), false);
});

function host(version, more = {}) {
  const h = { version, asked: [], ...more };
  h.link = { ask: async (verb, args = []) => {
    h.asked.push([verb, ...args]);
    if (h.fail?.[verb]) throw h.fail[verb];
    if (verb === 'upgrade') h.version = args[0];
    return { version: h.version };
  } };
  return h;
}

test('the program of the host follows the console, never backwards and never while something changes', async () => {
  const old = host('1.0.0');
  let busy = true;
  const check = makeProgramCheck({ link: () => old.link, current: '1.1.0', busy: () => busy });
  assert.equal(check.state(), null);
  await check.check();
  assert.deepEqual([check.state().state, old.asked], ['waiting', [['version']]]);
  busy = false;
  await check.check();
  assert.deepEqual([check.state(), old.asked.at(-1)], [{ version: '1.1.0', state: 'current', error: null }, ['upgrade', '1.1.0']]);
  const newer = host('1.2.0');
  const other = makeProgramCheck({ link: () => newer.link, current: '1.1.0' });
  await other.check();
  assert.deepEqual([other.state().state, newer.asked], ['current', [['version']]]);
});

test('a program without this request, one that fails and one that does not answer', async () => {
  const run = async (h) => { const c = makeProgramCheck({ link: () => h.link, current: '1.1.0' }); await c.check(); return c.state(); };
  assert.equal((await run(host(null, { fail: { version: new Problem(409, 'Unknown request.') } }))).state, 'by-hand');
  const failed = await run(host('1.0.0', { fail: { upgrade: new Problem(409, 'GitHub does not answer from the Proxmox server.') } }));
  assert.deepEqual(failed, { version: '1.0.0', state: 'failed', error: 'GitHub does not answer from the Proxmox server.' });
  assert.equal(await run(host(null, { fail: { version: new Problem(503, 'gone') } })), null);
  await makeProgramCheck({ link: () => null }).check();
});

test('what was asked to one server says nothing about another', async () => {
  const [a, b] = [host('1.1.0'), host('1.0.0')];
  let now = a;
  const check = makeProgramCheck({ link: () => now.link, current: '1.1.0' });
  await check.check();
  now = b;
  assert.equal(check.state(), null);
  assert.deepEqual(b.asked, []);
});
