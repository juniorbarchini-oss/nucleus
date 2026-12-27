import assert from 'node:assert/strict';
import { test } from 'node:test';
import { searchImages } from '../hub.js';

const answers = (results, ok = true) => async () => ({ ok, status: ok ? 200 : 429, json: async () => ({ results }) });

test('gives full names, and leaves out what is not one', async () => {
  const get = answers([{ repo_name: 'nginx', short_description: 'web', is_official: true }, { repo_name: 'me/app' }, { repo_name: 'bad name;' }]);
  assert.deepEqual(await searchImages('x', { get }), [
    { name: 'docker.io/library/nginx', description: 'web', official: true }, { name: 'docker.io/me/app', description: '', official: false }]);
});

test('the text goes as data', async () => {
  let asked;
  await searchImages('a&page=9', { get: async (url) => { asked = url; return answers([])(); } });
  assert.match(asked, /query=a%26page%3D9$/);
});

test('a search that fails is a 502', async () => {
  for (const get of [answers([], false), async () => { throw new Error('down'); }, async () => ({ ok: true, json: async () => ({}) })]) {
    await assert.rejects(searchImages('x', { get }), (e) => e.status === 502);
  }
});
