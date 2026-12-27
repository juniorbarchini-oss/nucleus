// Asks the registry, through the Docker of the host, which digest a tag has now. Docker
// signs in there with what the host already has; nothing is downloaded.
import { Problem } from '../errors.js';

const REFERENCE = /^[a-z0-9][a-zA-Z0-9._:/-]*:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const BUSY = /toomanyrequests|too many requests|rate limit|\b429\b/i;
const WAITS = [3000, 9000]; // a registry that is busy is often free again in seconds
export const BUSY_WORDS = 'The registry is busy: it has too many requests now. Nothing was changed. Try again in a few minutes.';

export function makeProbe(hosts, { waits = WAITS, sleep = (ms) => new Promise((done) => { setTimeout(done, ms); }) } = {}) {
  return async (app, tag) => {
    const ref = `${app.image}:${tag}`;
    if (!REFERENCE.test(ref) || ref.includes('..')) throw new Problem(400, 'The name of the image is not valid.');
    let answer;
    for (let i = 0; !answer; i += 1) {
      try {
        answer = await hosts.link(app.host).api('GET', `/distribution/${ref}/json`, { timeout: 30000 }) ?? {};
      } catch (e) {
        if (e.status === 503) throw e;
        const busy = BUSY.test(e.said ?? '');
        if (busy && i < waits.length) {
          await sleep(waits[i]);
          continue;
        }
        // The registry's own words may carry an address with a key, so they are not shown.
        throw new Problem(502, busy ? BUSY_WORDS : `The registry does not give ${ref}.`);
      }
    }
    const digest = answer?.Descriptor?.digest;
    if (!DIGEST.test(digest)) throw new Problem(502, `The registry does not give ${ref}.`);
    return { tag, digest, update: !app.digests.includes(digest) };
  };
}
