// Searches images in Docker Hub, so that nobody has to know their full name.
import { Problem } from './errors.js';

const MOST = 10;
const NAME = /^[a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)?$/;

export async function searchImages(text, { get = fetch, timeout = 10000 } = {}) {
  let found;
  try {
    const answer = await get(`https://hub.docker.com/v2/search/repositories/?page_size=${MOST}&query=${encodeURIComponent(text)}`, { signal: AbortSignal.timeout(timeout) });
    if (!answer.ok) throw new Error(`status ${answer.status}`);
    found = (await answer.json()).results.filter((r) => NAME.test(r.repo_name)).slice(0, MOST);
  } catch {
    throw new Problem(502, 'Docker Hub did not answer the search.');
  }
  return found.map((r) => ({
    name: `docker.io/${r.repo_name.includes('/') ? r.repo_name : `library/${r.repo_name}`}`,
    description: String(r.short_description ?? '').slice(0, 200), official: r.is_official === true,
  }));
}
