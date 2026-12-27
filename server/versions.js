// Which newer version each app has. The host program asks the registry; the answers are kept here.
import { Problem } from './errors.js';

const AT_ONCE = 2;
const DATE = /^(19|20)\d{6}/;

// v2026.07.2-alpine -> its prefix, numbers and suffix. A word such as latest gives null.
function parse(tag) {
  const found = /^(v?)(\d+(?:\.\d+)*)((?:[^\d.].*)?)$/.exec(tag ?? '');
  if (!found) return null;
  const parts = found[2].split('.');
  // 7f3a9c is a commit, not version 7.
  if (parts.length === 1 && /^[a-z\d]/i.test(found[3])) return null;
  return { tag, prefix: found[1], parts, suffix: found[3], numbers: parts.map(BigInt) };
}

export const isVersion = (tag) => parse(tag) !== null;

function compare(a, b) {
  const both = Math.min(a.numbers.length, b.numbers.length);
  for (let i = 0; i < both; i++) {
    if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] < b.numbers[i] ? -1 : 1;
  }
  return a.numbers.length - b.numbers.length;
}

const padded = (part) => part.length > 1 && part[0] === '0';
// 07 and 8 do not belong to one series, nor do 7 and 08; 10 fits in both.
// A build date in the place of a small number would win forever.
const samePart = (a, b) => !(padded(a) && b.length < a.length) && !(padded(b) && a.length < b.length) && (DATE.test(a) || !DATE.test(b));
const sameShape = (a, b) => a.prefix === b.prefix && a.suffix === b.suffix && a.parts.length === b.parts.length
  && a.parts.every((part, i) => samePart(part, b.parts[i]));

export function newer(installed, tags) {
  const mine = parse(installed);
  if (!mine) return null;
  let best = mine;
  for (const tag of tags) {
    const other = parse(tag);
    if (other && sameShape(mine, other) && compare(other, best) > 0) best = other;
  }
  return best === mine ? null : best.tag;
}

const YEAR = /^20\d\d$/;
// 1.9 -> 2.0 needs a person. 2026.12 -> 2027.1 is only the next year.
const sameMajor = (a, b) => a.numbers[0] === b.numbers[0] || (a.parts.length > 1 && YEAR.test(a.parts[0]) && YEAR.test(b.parts[0]));

// The versions of the same kind that can be put without reading their notes first.
export function withinMajor(installed, tags) {
  const mine = parse(installed);
  if (!mine) return installed ? [installed] : [];
  const others = tags.filter((tag) => { const other = parse(tag); return other && sameShape(mine, other) && sameMajor(mine, other); });
  return sorted([...new Set([installed, ...others])]);
}

export const newerMinor = (installed, tags) => newer(installed, withinMajor(installed, tags));

export function sorted(tags) {
  const versions = [];
  const words = [];
  for (const tag of tags) {
    const version = parse(tag);
    if (version) versions.push(version);
    else words.push(tag);
  }
  versions.sort((a, b) => compare(b, a) || Boolean(a.suffix) - Boolean(b.suffix));
  return [...versions.map((v) => v.tag), ...words.sort()];
}

// `probe` tells the digest a tag has now, and whether it is another than the installed one.
// `review` says what stops that update: [{code, message}], or null if it could not be known.
// `place` is where the apps are: what was asked of one server is neither asked nor kept in another.
export function makeVersions({
  ask, store, now = Date.now, every = 12 * 3600e3, file = 'versions', key = (app) => app.vmid, name = (app) => ({ vmid: app.vmid }),
  pick = newer, rebuilt = false, tags = (image) => ask('tags', [image]).then((answer) => answer.tags), probe = (app, tag) => ask('check', [app.vmid, tag]), review = null, place = () => null,
}) {
  const load = () => store.read(file, {});
  // What was found for another installed image says nothing about this one.
  const known = (all, id, app) => {
    const entry = all[id];
    return entry && ['image', 'tag', 'digest'].every((k) => entry[k] === (app[k] ?? null)) ? entry : null;
  };

  async function look(app, tagsOf, stay) {
    const tag = (parse(app.tag) ? pick(app.tag, await tagsOf(app.image)) : app.tag) ?? (rebuilt ? app.tag : null);
    stay();
    if (!tag) return null;
    const answer = await probe(app, tag);
    if (!answer.update) return null;
    return { tag, digest: answer.digest };
  }

  const same = (a, b) => a?.tag === b.tag && a.digest === b.digest;

  // One review at a time on each host, and a slow host delays no other. The answer is kept only if
  // the update is still the same and nobody reviewed it meanwhile.
  const reviews = new Map(); // app: how many were kept
  function keep(id, app, update, blocked) {
    const all = load();
    if (!same(known(all, id, app)?.update, update)) return;
    all[id].update = { ...all[id].update, blocked };
    store.write(file, all);
    reviews.set(id, (reviews.get(id) ?? 0) + 1);
  }
  async function reviewAll(found) {
    const hosts = Map.groupBy(found, ({ app }) => app.host);
    await Promise.all([...hosts.values()].map(async (list) => {
      for (const { app, update } of list) {
        const id = key(app);
        const before = reviews.get(id);
        // One that fails says nothing new.
        try {
          const blocked = await review(app, update);
          if (reviews.get(id) === before) keep(id, app, update, blocked);
        } catch (e) {
          if (!e.status) console.error(e);
        }
      }
    }));
  }

  // Reads the file again each time, because other checks may have ended meanwhile.
  function record(app, result) {
    const all = load();
    const time = new Date(now()).toISOString();
    const last = known(all, key(app), app) || { image: app.image ?? null, tag: app.tag ?? null, digest: app.digest ?? null, update: null, checkedAt: null };
    // Until it is reviewed again, what stopped the same update still does.
    if (review && result.update) result.update.blocked = same(last.update, result.update) ? last.update.blocked ?? null : null;
    all[key(app)] = { ...last, ...result, triedAt: time, ...(result.error ? {} : { checkedAt: time }) };
    store.write(file, all);
  }

  return {
    async check(apps) {
      const lists = new Map();
      const tagsOf = (image) => {
        if (!lists.has(image)) lists.set(image, tags(image));
        return lists.get(image);
      };
      const here = place();
      const moved = () => place() !== here;
      const stay = () => { if (moved()) throw new Problem(503, 'The server was changed during the check.'); };
      const answers = [];
      const found = [];
      const waiting = [...apps.entries()];
      const work = async () => {
        while (waiting.length) {
          const [i, app] = waiting.shift();
          let error = null;
          try {
            stay(); // before asking anything, before the check of an app and before it is written
            const update = await look(app, tagsOf, stay);
            stay();
            record(app, { update, error });
            if (update && review) found.push({ app, update });
          } catch (e) {
            error = e.message || 'The check failed.';
            // When the store is what fails, there is nowhere to note it.
            try { if (!moved()) record(app, { error }); } catch {}
          }
          answers[i] = { ...name(app), error };
        }
      };
      await Promise.all(Array.from({ length: AT_ONCE }, work));
      await reviewAll(found);
      return answers;
    },
    get(id, app) {
      const entry = known(load(), id, app);
      return { update: entry?.update ?? null, checkedAt: entry?.checkedAt ?? null, checkError: entry?.error ?? null };
    },
    // A later review of the same update, such as the one a person has just read.
    reviewed: keep,
    // A failure counts as tried, so a registry that refuses is not asked again at once.
    due(apps) {
      const all = load();
      return apps.filter((app) => {
        if (!app.image) return false;
        const entry = known(all, key(app), app);
        return !entry || Math.abs(now() - Date.parse(entry.triedAt)) >= every;
      });
    },
    forget(id) {
      const all = load();
      if (!(id in all)) return;
      delete all[id];
      store.write(file, all);
    },
  };
}
