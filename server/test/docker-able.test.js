import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linkedDocker } from './fake-docker.js';

test('a host says if it can run the program, and only a clear answer counts', async (t) => {
  let said = 'yes\n';
  let script;
  const { link } = await linkedDocker(t, {}, { commands: (text) => { script = text; return said; } });
  for (const odd of ['unknown\n', '', 'sh: not found\n']) {
    said = odd;
    await assert.rejects(link.hasProgram(), (e) => e.status === 503);
  }
  said = 'no\n';
  assert.equal(await link.hasProgram(), false);
  said = 'yes\n';
  assert.equal(await link.hasProgram(), true);

  // The words themselves, in a real shell with another PATH and another folder of saves.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'able-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const run = (exit) => {
    fs.rmSync(`${dir}/bin`, { recursive: true, force: true });
    fs.mkdirSync(`${dir}/bin`);
    if (exit !== null) fs.writeFileSync(`${dir}/bin/python3`, `#!/bin/sh\nexit ${exit}\n`, { mode: 0o755 });
    return execFileSync('/bin/sh', ['-c', script.replaceAll('/var/backups/oci-console', `${dir}/saves`).replace(/^'sh'/, "'/bin/sh'")], { env: { PATH: `${dir}/bin` } }).toString().trim();
  };
  assert.deepEqual([run(0), run(3), run(null), run(1)], ['yes', 'no', 'no', 'unknown']);
  fs.mkdirSync(`${dir}/saves`);
  assert.deepEqual([run(0), run(3), run(null)], ['yes', 'unknown', 'unknown']);
});
