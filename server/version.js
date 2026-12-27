// Which version this is, and whether a newer one has been released. One small request to GitHub every
// 12 hours, or when a person asks; nothing about this installation is sent. Adapted from Tandem.
import fs from 'node:fs';
import { Problem } from './errors.js';

export const VERSION = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
export const REPOSITORY = 'juniorbarchini-oss/nucleus';
export const IMAGE = `ghcr.io/${REPOSITORY}`;
export const HOURS = 12;
const LATEST = `https://api.github.com/repos/${REPOSITORY}/releases/latest`;
const RELEASE = /^v?(\d+)\.(\d+)\.(\d+)$/;
const NOTES = 8000;

const parts = (version) => RELEASE.exec(version ?? '')?.slice(1).map(Number) ?? null;
// Whether `a` is a later release than `b`. What is not a plain release is never later.
export function later(a, b) {
  const [x, y] = [parts(a), parts(b)];
  if (!x || !y) return false;
  const i = x.findIndex((n, at) => n !== y[at]);
  return i >= 0 && x[i] > y[i];
}

async function latest() {
  const res = await fetch(LATEST, { headers: { 'User-Agent': 'Nucleus-update-check', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15000) });
  if (res.status === 404) return null; // nothing released yet
  if (res.status === 403 || res.status === 429) throw new Problem(503, 'GitHub is busy. Try again in a few minutes.');
  if (!res.ok) throw new Problem(502, `GitHub answered with an error (${res.status}).`);
  return res.json();
}

export function makeVersionCheck({ store, current = VERSION, enabled = true, ask = latest, now = Date.now, every = HOURS * 3600e3 }) {
  let seen = store.read('release', null); // {version, notes, url, at}: the last answer
  let error = null;
  let tried = -Infinity;
  let asking = null;

  async function look() {
    tried = now();
    try {
      const found = await ask();
      const version = found && !found.draft && !found.prerelease && RELEASE.test(found.tag_name) ? found.tag_name.replace(/^v/, '') : null;
      seen = {
        version, at: new Date(now()).toISOString(),
        notes: version && typeof found.body === 'string' ? found.body.slice(0, NOTES) : null,
        url: version ? `https://github.com/${REPOSITORY}/releases/tag/v${version}` : null,
      };
      error = null;
      store.write('release', seen);
    } catch (e) {
      if (!e.status && e.name !== 'TimeoutError' && e.name !== 'TypeError') console.error(e);
      error = e.status ? e.message : 'GitHub does not answer. Check the connection to the internet.';
    }
  }

  return {
    state() {
      const available = later(seen?.version, current);
      return {
        current, enabled, everyHours: Math.round(every / 3600e3), latest: seen?.version ?? null, available,
        notes: available ? seen.notes : null, url: available ? seen.url : null, checkedAt: seen?.at ?? null, error,
      };
    },
    // Two requests at the same time are one.
    check() {
      asking ??= look().finally(() => { asking = null; });
      return asking;
    },
    due: () => enabled && now() - Math.max(tried, Date.parse(seen?.at ?? 0) || 0) >= every,
  };
}

// The program on the Proxmox server follows the version of the console. The console only says which
// release: the program downloads it by itself from the project, so nothing else can be put there.
export function makeProgramCheck({ link, current = VERSION, busy = () => false }) {
  let state = null; // {version, state, error}
  let of = null; // the link it is about
  let working = null;

  async function look() {
    const here = link();
    if (of !== here) state = null;
    of = here;
    if (!here) return;
    const tell = (value) => { if (link() === here) state = value; };
    let version = null;
    try {
      ({ version } = await here.ask('version'));
    } catch (e) {
      if (e.status !== 409) return; // it does not answer: nothing is known, and it is asked again later
    }
    if (!version) return tell({ version: null, state: 'by-hand', error: 'The program on the Proxmox server is too old to update itself. Install it again in Settings.' });
    if (!later(current, version)) return tell({ version, state: 'current', error: null });
    if (await busy()) return tell({ version, state: 'waiting', error: null });
    tell({ version, state: 'updating', error: null });
    try {
      const done = await here.ask('upgrade', [current], undefined, 300000);
      tell({ version: done.version, state: 'current', error: null });
    } catch (e) {
      if (!e.status) console.error(e);
      tell({ version, state: 'failed', error: e.status ? e.message : 'The program could not be updated.' });
    }
  }
  return {
    state: () => (link() && of === link() ? state : null),
    check() {
      working ??= look().finally(() => { working = null; });
      return working;
    },
  };
}
