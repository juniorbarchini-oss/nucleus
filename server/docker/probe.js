// Asks the registry, through the Docker of the host, which digest a tag has now. Docker
// signs in there with what the host already has; nothing is downloaded.
import { Problem } from '../errors.js';

const REFERENCE = /^[a-z0-9][a-zA-Z0-9._:/-]*:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

export function makeProbe(hosts) {
  return async (app, tag) => {
    const ref = `${app.image}:${tag}`;
    if (!REFERENCE.test(ref) || ref.includes('..')) throw new Problem(400, 'The name of the image is not valid.');
    let answer;
    try {
      answer = await hosts.link(app.host).api('GET', `/distribution/${ref}/json`, { timeout: 30000 });
    } catch (e) {
      if (e.status === 503) throw e;
      // The registry's own words may carry an address with a key, so they are not shown.
      throw new Problem(502, /toomanyrequests|too many requests|rate limit/i.test(e.said ?? '') ? 'The registry says: too many requests.' : `The registry does not give ${ref}.`);
    }
    const digest = answer?.Descriptor?.digest;
    if (!DIGEST.test(digest)) throw new Problem(502, `The registry does not give ${ref}.`);
    return { tag, digest, update: !app.digests.includes(digest) };
  };
}
