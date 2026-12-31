// The versions that a registry has of each image. Some images have tens of thousands, and reading them
// takes minutes: a check waits for them, but a page gets the last list that was read.
import { Problem } from './errors.js';
import { explain } from './registry.js';

function listsOf(link, patience) {
  const lists = new Map();
  const reading = new Map();

  // The list as it is now, however long it takes. Those who ask meanwhile share the answer.
  function read(image) {
    if (!reading.has(image)) {
      const answer = link.tags(image)
        .then((tags) => { lists.set(image, tags); return tags; }, (e) => { throw explain(e, image); })
        .finally(() => reading.delete(image));
      reading.set(image, answer);
    }
    return reading.get(image);
  }

  // For a page. The reading goes on, so the next one gets the new list.
  async function list(image) {
    let timer;
    const late = new Promise((done) => { timer = setTimeout(done, patience, null); });
    try {
      const tags = await Promise.race([read(image), late]) ?? lists.get(image);
      if (tags) return tags;
    } finally {
      clearTimeout(timer);
    }
    throw new Problem(503, `The versions of ${image} are still being read, because the registry is slow. Open this page again in a few minutes.`);
  }

  return { read, list };
}

// What was read through one server is forgotten with its link, and shared by all who read through it.
const known = new WeakMap();
export function makeTags({ link, patience = 5000 }) {
  function here() {
    const now = link();
    if (!now) throw new Problem(503, 'No Proxmox server is connected.');
    if (!known.has(now)) known.set(now, listsOf(now, patience));
    return known.get(now);
  }
  return { read: async (image) => here().read(image), list: async (image) => here().list(image) };
}
