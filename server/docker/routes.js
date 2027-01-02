// What each request about Docker does.
import { Problem } from '../errors.js';
import { goodId } from '../live.js';
import { goodName } from './apps.js';
import { isVersion, withinMajor } from '../versions.js';

const TAG = /^\w[\w.-]{0,127}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REVISION = /^[0-9a-f]{64}$/;
const RECENT = 24 * 3600e3; // two checks

function good(rule, value, what) {
  if (typeof value !== 'string' || !rule.test(value)) throw new Problem(400, `The ${what} is not valid.`);
  return value;
}
// What the person confirmed that will not be saved.
function accepted(accept) {
  const list = (v) => Array.isArray(v) && v.every((p) => typeof p === 'string');
  if (!accept || !list(accept.outside) || !list(accept.changed)) throw new Problem(400, 'What will not be saved is not confirmed.');
  return { outside: accept.outside, changed: accept.changed };
}

// What stops an update for more than a moment.
export const lasting = (problems) => problems.filter((p) => p.code !== 'busy');

export function dockerRoutes(route, { hosts, apps, engine, versions, show, tags, probe, own = null, now = Date.now }) {
  const withState = (host) => ({ ...host, ...apps.state(host.name) });
  // Only what comes from a registry and is not held to one digest has versions.
  async function followed({ host, name }) {
    const seen = await apps.one(host, name);
    const mine = apps.checkable().find((a) => a.host === host && a.name === name);
    if (!mine) throw new Problem(409, `${name} does not follow a version of a registry, so there is nothing to choose.`);
    return { seen, mine };
  }
  // Containers with the same image and tag change together, so the console may be one of them. Its own
  // released image is the only one that it changes for itself: the host does the work while it is away.
  async function withMe(seen) {
    if (seen.self) return seen.image !== own;
    apps.changed(seen.host); // one made a moment ago counts too
    return (await apps.overview()).docker.some((a) => a.self && a.host === seen.host && a.image === seen.image && a.tag === seen.tag);
  }
  async function mayChange({ host, name }) {
    if (await withMe(await apps.one(host, name))) throw new Problem(409, 'The console cannot update itself.');
  }
  async function change(host, begin) {
    try {
      return await begin();
    } finally {
      apps.changed(host);
      show();
    }
  }
  route('GET', '/api/docker/hosts', 'admin', async () => {
    await apps.overview();
    return hosts.list().map(withState);
  });
  route('POST', '/api/docker/hosts/probe', 'admin', ({ body }) => hosts.probe(body));
  route('POST', '/api/docker/hosts', 'admin', async ({ body }) => {
    const made = await hosts.add(body);
    await apps.overview();
    show();
    return withState(made);
  });
  route('DELETE', '/api/docker/hosts/:host', 'admin', async ({ params }) => {
    if (engine.busy(params.host)) throw new Problem(409, `An operation is running on ${params.host}. Try again when it ends.`);
    const done = await hosts.remove(params.host);
    apps.forget(params.host);
    show();
    return done;
  });
  route('GET', '/api/docker/:host/:name', 'viewer', ({ params }) => apps.one(params.host, params.name));
  route('GET', '/api/docker/:host/:name/logs', 'admin', async ({ params, url }) => {
    const lines = url.searchParams.get('lines') ?? '200';
    if (!/^\d{1,5}$/.test(lines)) throw new Problem(400, 'The number of lines is not valid.');
    return { lines: await apps.logs(params.host, params.name, Number(lines), url.searchParams.get('covered') === '1') };
  });
  route('GET', '/api/docker/:host/:name/tags', 'admin', async ({ params }) => {
    const { mine } = await followed(params);
    // A word such as latest has no others to choose from, so the registry is not asked.
    return { tags: isVersion(mine.tag) ? withinMajor(mine.tag, await tags(mine.image)) : [mine.tag] };
  });
  route('GET', '/api/docker/:host/:name/review', 'admin', async ({ params, url }) => {
    const save = url.searchParams.get('save');
    if (save !== null) {
      goodId(save);
      await mayChange(params);
      return { host: params.host, ...await engine.reviewSave(params.host, params.name, save) };
    }
    const tag = good(TAG, url.searchParams.get('tag'), 'version');
    const { mine, seen } = await followed(params);
    // The last check already said which build it is. The registry is asked about another version, or when
    // no check has ended well for a day: an old build may be gone.
    const { update: found, checkedAt } = versions.get(`${params.host}/${params.name}`, mine);
    const digest = found?.tag === tag && now() - Date.parse(checkedAt) < RECENT ? found.digest : (await probe(mine, tag)).digest;
    const answer = await engine.review(params.host, params.name, tag, digest);
    if (await withMe(seen)) answer.problems.push({ code: 'self', message: 'The console cannot update itself.' });
    versions.reviewed(`${params.host}/${params.name}`, mine, { tag, digest }, lasting(answer.problems));
    return { host: params.host, ...answer };
  });
  route('GET', '/api/docker/:host/:name/saves', 'admin', ({ params }) => engine.saves(params.host, goodName(params.name)));
  route('POST', '/api/docker/:host/:name/update', 'admin', async ({ params, body }) => {
    const wanted = {
      name: goodName(params.name), tag: good(TAG, body.tag, 'version'), digest: good(DIGEST, body.digest, 'digest'),
      revision: good(REVISION, body.revision, 'review'), accept: accepted(body.accept),
    };
    goodId(body.id);
    await mayChange(params);
    return change(params.host, () => engine.update(params.host, body.id, wanted));
  });
  route('POST', '/api/docker/:host/:name/rollback', 'admin', async ({ params, body }) => {
    const wanted = { name: goodName(params.name), save: goodId(body.save), revision: good(REVISION, body.revision, 'review'), accept: accepted(body.accept) };
    goodId(body.id);
    if (body.confirm !== params.name) throw new Problem(400, `Type the name of the app, ${params.name}, to go back.`);
    await mayChange(params);
    return change(params.host, () => engine.rollback(params.host, body.id, wanted));
  });
  route('POST', '/api/docker/:host/:name/power', 'admin', async ({ params, body }) => {
    await apps.power(params.host, params.name, body.action);
    show();
    return { ok: true };
  });
}
