// Decisions of the import form: what is preselected, when it can be sent and with what.
// No React and no requests here. Every question to the server has an id; only the answer to the last one counts.

export const MANAGE_ONLY = 'manage-only';
export const SEARCH = 'search';
const IMAGE = 'image';

const REPOSITORY = /^[a-z0-9][a-z0-9.-]*(?::\d+)?(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)+$/;
const TAG = /^\w[\w.-]{0,127}$/;
const MOST_VERSIONS = 100;
const DEFAULT_PORT = '80';

export const EMPTY = {
  request: null, // {id, image, tag} still waiting for its answer
  asked: { image: null, tag: null }, // the last question, for "Try again"
  answer: null, // the one for the current image and version
  error: '',
  search: null, // {id, status: 'running' | 'none' | 'failed', message}: which version has the container's files
  found: null, // {digest, answer}: the version that the search found, already compared
  files: null, // {id, digest, status: 'waiting' | 'done' | 'failed', answer, message}: the container's files against those of the version
  sure: false, // the person says that it is that version, although its files are others
  running: null,
  choice: '', // '', IMAGE, SEARCH or MANAGE_ONLY
  images: [],
  image: null,
  tags: [],
  tag: null,
  suggested: null, // {image, tag} from the host’s identification of the container
  backup: null,
  stage: null,
  health: { type: 'running' },
  edited: { backup: false, stage: false, health: false },
  moreOpen: false,
};

const union = (...names) => [...new Set(names.filter(Boolean))];

export function reduce(state, action) {
  switch (action.type) {
    case 'ask': return ask(state, action);
    case 'answer': return action.id === state.request?.id ? receive(state, action.answer) : state;
    case 'fail': return action.id === state.request?.id ? { ...state, request: null, error: action.message } : state;
    case 'find': return { ...state, search: { id: action.id, status: 'running' } };
    case 'found':
      if (!isSearching(state, action.id)) return state;
      return action.answer.tag && isWhole(action.answer)
        ? { ...state, search: null, found: { digest: action.answer.digest, answer: action.answer } }
        : { ...state, search: { id: action.id, status: 'none' } };
    case 'not-found': return isSearching(state, action.id) ? { ...state, search: { id: action.id, status: 'failed', message: action.message } } : state;
    case 'another': return { ...state, tag: null, files: null, sure: false, search: null };
    case 'compare': return { ...state, files: { id: action.id, digest: action.digest, status: 'waiting' }, sure: false };
    case 'compared':
      if (!isWhole(action.answer)) return reduce(state, { type: 'not-compared', id: action.id, message: OLD_HOST });
      return ofThis(state, action) ? { ...state, files: { ...state.files, status: 'done', answer: action.answer } } : state;
    case 'not-compared': return ofThis(state, action) ? { ...state, files: { ...state.files, status: 'failed', message: action.message } } : state;
    case 'sure': return { ...state, sure: action.value };
    case 'search': return { ...state, choice: SEARCH, request: null, error: '', search: null };
    case 'manage-only': return openIfMissing({ ...state, choice: MANAGE_ONLY, request: null, error: '', search: null });
    case 'back': return openIfMissing({ ...state, choice: IMAGE });
    case 'backup': return { ...state, backup: action.value, edited: { ...state.edited, backup: true } };
    case 'stage': return { ...state, stage: action.value, edited: { ...state.edited, stage: true } };
    case 'health': return { ...state, health: action.value, edited: { ...state.edited, health: true } };
    case 'more': return { ...state, moreOpen: !state.moreOpen };
    default: return state;
  }
}

// The host program is updated apart from the console, so it can be an older one.
const OLD_HOST = 'The program on the Proxmox host is older than this console. Update it to compare the files.';
const isWhole = (answer) => ['files', 'changed', 'extra'].every((k) => Number.isInteger(answer?.[k])) && Array.isArray(answer.names) && Array.isArray(answer.extra_names);

const ofThis = (state, { id }) => state.files?.status === 'waiting' && state.files.id === id;

const isSearching = (state, id) => state.search?.status === 'running' && state.search.id === id;

function ask(state, { id, image = null, tag = null }) {
  const next = { ...state, request: { id, image, tag }, asked: { image, tag }, answer: null, error: '', search: null, files: null, sure: false };
  if (!image) return next;
  return {
    ...next, choice: IMAGE, image, tag, images: union(...state.images, image), tags: image === state.image ? state.tags : [],
  };
}

function receive(state, answer) {
  const { image: askedImage, tag: askedTag } = state.request;
  const image = answer.image ?? askedImage;
  const suggested = answer.suggested && answer.tag ? answer.tag : null;
  const published = answer.tags?.length ? answer.tags : (askedImage ? state.tags : []);
  return openIfMissing({
    ...state,
    request: null,
    answer,
    files: answer.suggestion_source === 'archive' && answer.digest && isWhole(answer.comparison)
      ? { digest: answer.digest, status: 'done', answer: answer.comparison } : null,
    running: answer.running,
    choice: image ? IMAGE : '',
    images: askedImage ? union(...state.images, image) : union(...(answer.images || []), image),
    image,
    tags: published,
    tag: askedTag ? answer.tag ?? askedTag : suggested,
    suggested: suggested ? { image, tag: suggested } : state.suggested,
    backup: state.edited.backup ? state.backup : answer.backup_storage,
    stage: state.edited.stage ? state.stage : answer.stage_storage,
    health: state.edited.health ? state.health : answer.health || { type: 'running' },
  });
}

function openIfMissing(state) {
  const missing = (state.choice && !state.backup) || (state.choice === IMAGE && !state.stage);
  return missing ? { ...state, moreOpen: true } : state;
}

export const isFindingOut = (state) => Boolean(state.request && !state.request.image);
export const isSuggested = (state) => Boolean(state.tag && state.suggested?.image === state.image && state.suggested.tag === state.tag);

// Coming back to an image whose answer is still at hand needs no new question.
export const hasAnswerFor = (state, image) => state.answer?.image === image && state.image === image;

export function differencesOf(state) {
  return state.choice === IMAGE && state.tag && state.answer?.tag === state.tag ? state.answer.differences || [] : [];
}

// The image whose versions have to be searched for the one that the container runs, or null.
export function imageToSearch(state) {
  const { answer } = state;
  return state.choice === IMAGE && !state.request && !state.tag && state.tags.length > 0 && answer?.image === state.image && !answer.problem ? state.image : null;
}

export const isFound = (state) => Boolean(state.tag && state.found && state.found.digest === state.answer?.digest);

// The version whose files have to be compared, or null when there is none yet.
export function digestToCompare(state) {
  const { answer } = state;
  return state.choice === IMAGE && !state.request && state.tag && answer?.image === state.image && answer.tag === state.tag ? answer.digest || null : null;
}

// What the comparison found: {status, files, changed, extra, names, message}, or null when there is no version to compare.
export function comparisonOf(state) {
  const digest = digestToCompare(state);
  if (!digest) return null;
  if (state.files?.digest !== digest || state.files.status === 'waiting') return { status: 'waiting' };
  if (state.files.status === 'failed') return { status: 'failed', message: state.files.message };
  const { files, changed, extra, names, extra_names: others } = state.files.answer;
  return { status: changed || extra ? 'different' : files ? 'same' : 'nothing', files, changed, extra, names: [...names, ...others] };
}

// Why it cannot be imported yet, or null when it can.
export function whatIsMissing(state) {
  if (state.request) {
    if (state.request.tag) return `Checking version ${state.request.tag}…`;
    return state.request.image ? 'Looking up its versions…' : 'Finding out what this container is…';
  }
  if (!state.choice || state.choice === SEARCH) return 'Choose an image.';
  if (state.choice === IMAGE) {
    if (!state.tag) return state.search?.status === 'running' ? 'Finding out its version…' : 'Choose the installed version.';
    const { answer } = state;
    if (!answer?.digest || answer.image !== state.image || answer.tag !== state.tag) return 'This version could not be checked.';
    const { status } = comparisonOf(state);
    if (status === 'waiting') return `Comparing its files with ${state.tag}…`;
    if ((status === 'different' || status === 'failed') && !state.sure) return 'Choose the installed version, or confirm this one.';
  }
  if (!state.backup) return 'Choose a backup storage.';
  if (state.choice === IMAGE && !state.stage) return 'Choose a stage storage.';
  if (!isHealthValid(state.health)) return 'Check the health port.';
  return null;
}

// The button names the version, so that pressing it is what confirms it.
export const importLabel = (state) => (state.choice === IMAGE && state.tag ? `Import as ${state.tag}` : 'Import');

export function buildPayload(state) {
  if (whatIsMissing(state)) return null;
  const { answer, backup, stage, health } = state;
  if (state.choice === MANAGE_ONLY) return { image: null, backup_storage: backup, health };
  return { image: answer.image, tag: answer.tag, digest: answer.digest, backup_storage: backup, stage_storage: stage, health };
}

// ---------- Health check ----------

export function healthParts(health) {
  if (health.type === 'tcp') return { host: health.host, port: String(health.port), path: '/' };
  if (health.type !== 'http') return { host: '', port: DEFAULT_PORT, path: '/' };
  const [, scheme, host, port, path] = health.url.match(/^(https?):\/\/(\[[^\]]*\]|[^/:?#]*)(?::([^/?#]*))?(.*)$/) || [];
  return { host: host || '', port: port ?? (scheme === 'https' ? '443' : DEFAULT_PORT), path: path || '/' };
}

export function changeHealth(health, change, address) {
  const now = { type: health.type, ...healthParts(health), ...change };
  const host = now.host || address;
  if (now.type === 'running' || !host) return { type: 'running' };
  if (now.type === 'tcp') return { type: 'tcp', host, port: now.port === '' ? '' : Number(now.port) };
  const scheme = health.type === 'http' && health.url.startsWith('https:') ? 'https' : 'http';
  const kept = health.type === 'http' ? health : {};
  return { ...kept, type: 'http', url: `${scheme}://${host}:${now.port}${now.path.startsWith('/') ? '' : '/'}${now.path}` };
}

export function isHealthValid(health) {
  if (health.type === 'running') return true;
  const { host, port } = healthParts(health);
  return Boolean(host) && /^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
}

export const addressOf = (ip) => String(ip || '').split('/')[0].trim();

export function summarize(state) {
  const { backup, stage, health, choice } = state;
  const check = health.type === 'http' ? health.url : health.type === 'tcp' ? `port ${health.port}` : 'running only';
  return [
    `Backups: ${backup || 'please choose'}`,
    choice === IMAGE && `Stage: ${stage || 'please choose'}`,
    `Health check: ${check}`,
  ].filter(Boolean).join(' · ');
}

// ---------- Menus ----------

export function versionChoices(tags, text) {
  const typed = text.trim();
  const wanted = typed.toLowerCase();
  const known = tags.includes(typed);
  const found = tags.filter((tag) => tag !== typed && tag.toLowerCase().includes(wanted));
  if (known) found.unshift(typed);
  const items = found.slice(0, MOST_VERSIONS).map((tag) => ({ key: tag, title: tag, exact: tag === typed }));
  if (!known && TAG.test(typed)) items.push({ key: typed, title: `Use “${typed}”`, detail: 'Not in the list', exact: !tags.length });
  return { items, hidden: Math.max(0, found.length - MOST_VERSIONS) };
}

// "org/app:1.2" -> {image: "docker.io/org/app", tag: "1.2"}; null when it is not a full name.
export function parseImageName(text) {
  const [, name, tag = null] = text.trim().match(/^(.*?)(?::([^/:]+))?$/) || [];
  if (!name?.includes('/') || (tag !== null && !TAG.test(tag))) return null;
  const parts = name.split('/');
  const hasRegistry = /[.:]/.test(parts[0]) || parts[0] === 'localhost';
  if (!hasRegistry) parts.unshift('docker.io');
  if (parts[0] === 'docker.io' && parts.length === 2) parts.splice(1, 0, 'library');
  const image = parts.join('/');
  return REPOSITORY.test(image) && image.length <= 255 ? { image, tag } : null;
}

export const isSearchable = (text) => text.trim().length >= 2 && text.trim().length <= 60;

// `found` is the last search that ended: {text, images} or {text, error}. One for another text is ignored.
export function imageChoices(text, found) {
  const typed = parseImageName(text);
  const current = found?.text === text.trim() ? found : null;
  const items = (current?.images || []).map((i) => ({
    key: i.name, title: i.name, detail: i.description, official: i.official, exact: i.name === typed?.image && !typed.tag, value: { image: i.name, tag: null },
  }));
  if (typed && !items.some((i) => i.exact)) {
    const title = typed.tag ? `${typed.image}:${typed.tag}` : typed.image;
    items.unshift({ key: `typed ${title}`, title: `Use ${title}`, value: typed, exact: true });
  }
  return { items, error: current?.error || '', note: searchNote(text, current, items) };
}

function searchNote(text, current, items) {
  if (!isSearchable(text)) return items.length ? '' : 'Type at least 2 letters.';
  if (!current) return 'Searching Docker Hub…';
  if (current.error || items.length) return '';
  return 'Nothing found. Try another word, or type the full name, such as ghcr.io/org/app.';
}
