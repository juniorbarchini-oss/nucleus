import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const HERE = path.join(import.meta.dirname, '..');

test('the image carries every file the server starts with', () => {
  const copied = [...fs.readFileSync(path.join(HERE, '../Dockerfile'), 'utf8').matchAll(/^COPY server\/(\S+)/gm)].map((m) => m[1]);
  const seen = new Set();
  const follow = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, next] of fs.readFileSync(path.join(HERE, file), 'utf8').matchAll(/from '(\.[^']+)'/g)) follow(path.join(path.dirname(file), next));
  };
  follow('index.js');
  assert.ok(seen.size > 10);
  for (const file of seen) assert.ok(copied.includes(path.dirname(file) === '.' ? '*.js' : path.dirname(file)), `${file} is not in the image`);
  assert.match(fs.readFileSync(path.join(HERE, '../Dockerfile'), 'utf8'), /^COPY dockerhost \/app\/dockerhost$/m);
});
