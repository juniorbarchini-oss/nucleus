import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTags } from '../tags.js';
import { Problem } from '../errors.js';

// A link to a host whose answers the test gives by hand.
function host() {
  const asked = [];
  return { asked, tags: (image) => new Promise((give, refuse) => { asked.push({ image, give, refuse }); }) };
}
function setup() {
  const at = { link: host() };
  return { ...makeTags({ link: () => at.link, patience: 20 }), at, asked: at.link.asked };
}
const turn = () => new Promise((done) => setTimeout(done, 5));

test('a quick registry always gives a page its list of now', async () => {
  const { list, asked } = setup();
  for (const tags of [['1'], ['1', '2']]) {
    const page = list('a');
    await turn();
    asked.at(-1).give(tags);
    assert.deepEqual(await page, tags);
  }
  assert.equal(asked.length, 2);
});

test('one reading of a slow registry serves everybody', async () => {
  const { read, list, asked } = setup();
  const checks = [read('a'), read('a')];
  await assert.rejects(list('a'), (e) => e.status === 503 && /still being read/.test(e.message));
  assert.equal(asked.length, 1);
  asked[0].give(['1']);
  assert.deepEqual(await Promise.all(checks), [['1'], ['1']]);
});

test('while a slow registry is read again, a page gets the last list', async () => {
  const { read, list, asked } = setup();
  const first = read('a');
  await turn();
  asked[0].give(['1']);
  await first;
  assert.deepEqual(await list('a'), ['1']);
  asked[1].give(['1', '2']);
  await read('a');
  assert.deepEqual(await list('a'), ['1', '2']);
});

test('a refusal is told, forgets nothing and does not stay', async () => {
  const { read, list, asked } = setup();
  const first = read('a');
  await turn();
  asked[0].give(['1']);
  await first;
  const page = list('a');
  await turn();
  asked[1].refuse(new Problem(502, 'skopeo list-tags exited with 1: denied'));
  await assert.rejects(page, /does not give a\./);
  assert.deepEqual(await list('a'), ['1']); // asked again, and slow this time
  assert.equal(asked.length, 3);
});

test('a slow refusal after the page left breaks nothing', async () => {
  const { list, asked } = setup();
  await assert.rejects(list('a'), /still being read/);
  asked[0].refuse(new Problem(502, 'no'));
  await turn();
  const page = list('a');
  await turn();
  asked[1].give(['1']);
  assert.deepEqual(await page, ['1']);
});

test('another server starts with nothing of the one before', async () => {
  const { read, list, at } = setup();
  const [one, two] = [at.link, host()];
  const [full, half] = [read('a'), read('b')];
  await turn();
  one.asked[0].give(['1']);
  await full;
  at.link = two;
  await assert.rejects(list('a'), /still being read/); // not the list of the first one
  const other = read('b');
  await turn();
  assert.deepEqual(two.asked.map((x) => x.image), ['a', 'b']);
  one.asked[1].refuse(new Problem(503, 'closed'));
  await assert.rejects(half, { message: 'closed' });
  two.asked[1].give(['2']);
  assert.deepEqual(await other, ['2']);
  at.link = null;
  await assert.rejects(list('a'), /No Proxmox server/);
});
