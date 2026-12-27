// What nothing uses on a Docker host any more. A person looks and chooses what to remove; the program
// on the host looks again before removing each thing.
import { Problem } from '../errors.js';

const NEEDS = 'This host needs Python 3 and its YAML module (python3-yaml) to look for what is not used.';
const LOOK = 300000;
const REMOVE = 900000;
const MOST = 200;
const text = (v) => typeof v === 'string' && v.length > 0 && v.length <= 4096;
const SHAPES = {
  images: { id: text, revision: text },
  volumes: { name: text, revision: text },
};

// Images may go together. A volume can have data, so it goes alone.
function wanted(body) {
  const { kind, items, place } = body ?? {};
  const shape = Object.hasOwn(SHAPES, String(kind)) ? SHAPES[kind] : null;
  const fits = (item) => item && typeof item === 'object' && Object.keys(item).length === Object.keys(shape).length && Object.entries(shape).every(([k, ok]) => ok(item[k]));
  if (!shape || !Array.isArray(items) || !items.length || items.length > (kind === 'images' ? MOST : 1) || !items.every(fits) || !text(place)) throw new Problem(400, 'What to remove is not valid.');
  return { place, request: { kind, items } };
}

export function unusedRoutes(route, { hosts, engine, changed, looking = () => () => {}, now = Date.now }) {
  const removing = new Set();
  // Tells one machine from another with the same name.
  const placeOf = (name) => hosts.list().find((h) => h.name === name)?.hostKey;
  // With a connection of its own: looking may take minutes, and the rest goes on meanwhile.
  async function ask(host, ...what) {
    const link = hosts.apart(host);
    try {
      if (!await link.hasProgram()) throw new Problem(409, NEEDS);
      return await link.ask(...what);
    } finally {
      link.close();
    }
  }
  route('GET', '/api/docker/hosts/:host/unused', 'admin', async ({ params }) => {
    const [seen, place] = [looking(params.host), placeOf(params.host)];
    const found = await ask(params.host, 'unused', [], undefined, LOOK);
    seen(found);
    return { at: new Date(now()).toISOString(), place, ...found };
  });
  route('POST', '/api/docker/hosts/:host/unused/remove', 'admin', async ({ params: { host }, body }) => {
    const { place, request } = wanted(body);
    if (engine.busy(host)) throw new Problem(409, `An operation is running on ${host}. Try again when it ends.`);
    if (removing.has(host)) throw new Problem(409, `Something is being removed from ${host}. Try again when it ends.`);
    if (placeOf(host) && placeOf(host) !== place) throw new Problem(409, `${host} is not the machine that was looked at. Look again.`);
    removing.add(host);
    try {
      return await ask(host, 'remove', [], request, REMOVE);
    } finally {
      removing.delete(host);
      changed(host);
    }
  });
}
