// Small JSON files in the data folder, readable only by the console.
import fs from 'node:fs';
import path from 'node:path';

export function makeStore(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = (name) => path.join(dir, `${name}.json`);
  return {
    // A file that is missing gives the fallback; one that cannot be read is an error, never "empty".
    read(name, fallback) {
      let text;
      try {
        text = fs.readFileSync(file(name), 'utf8');
      } catch (e) {
        if (e.code === 'ENOENT') return fallback;
        throw new Error(`Cannot read ${file(name)}: ${e.message}`);
      }
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(`${file(name)} is damaged. Restore it from a backup, or remove it to start over.`);
      }
    },
    // A crash leaves either the old file or the new one.
    write(name, value) {
      const temporary = `${file(name)}.tmp`;
      const fd = fs.openSync(temporary, 'w', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(value, null, 1));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temporary, file(name));
    },
  };
}
