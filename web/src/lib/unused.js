// Helpers for the unified Docker "Unused" page (same format as Updates).
import { isNum } from './format.js';

export const MAX_IMAGES_PER_REMOVE = 200;

export function unusedRowKey(host, id) {
  return `${host}::${id}`;
}

export function shortImageId(id) {
  return String(id || '').replace(/^sha256:/i, '').slice(0, 12);
}

export function imageDisplayName(img) {
  if (!img) return 'No name';
  if (Array.isArray(img.tags) && img.tags.length > 0) return img.tags.join(', ');
  return 'No name';
}

export function sumImagesOwnBytes(images) {
  return (images || []).reduce((sum, img) => sum + (isNum(img?.own) ? img.own : 0), 0);
}

export function volumeConfirmName(vol) {
  const name = String(vol?.name || '');
  if (!name) return '';
  return vol?.anonymous ? name.slice(0, 12) : name;
}

// Total unused count (images + volumes) reported by GET /api/storage for the top-nav badge.
export function storageUnusedCount(storage) {
  const servers = storage?.servers;
  if (!Array.isArray(servers)) return 0;
  let total = 0;
  for (const s of servers) {
    if (s?.kind !== 'docker' || !s.unused) continue;
    if (isNum(s.unused.images) && s.unused.images > 0) total += s.unused.images;
    if (isNum(s.unused.volumes) && s.unused.volumes > 0) total += s.unused.volumes;
  }
  return total;
}

// A list that did not arrive whole says nothing: it must not be read as "nothing unused".
export function parseInventory(res) {
  const names = (v) => v === undefined || v === null || (Array.isArray(v) && v.every((n) => typeof n === 'string'));
  const rows = (list, key) => Array.isArray(list) && list.every((r) => r && typeof r === 'object' && typeof r[key] === 'string'
    && names(r.tags) && names(r.names) && names(r.watchers));
  if (!res || typeof res.place !== 'string' || !rows(res.images, 'id') || !rows(res.volumes, 'name')) {
    throw new Error('The answer did not arrive whole.');
  }
  return res;
}

// Flatten per-host unused scans into Images and Volumes sorted by size descending.
// Images with `keeps` and volumes with `revision: null` are excluded completely.
export function combineUnusedHosts(resultsByHost) {
  const images = [];
  const volumes = [];

  for (const [host, data] of Object.entries(resultsByHost || {})) {
    if (!data) continue;
    for (const img of data.images || []) {
      if (Array.isArray(img.keeps) && img.keeps.length > 0) continue;
      images.push({ ...img, host, place: data.place, rowKey: unusedRowKey(host, img.id) });
    }
    for (const vol of data.volumes || []) {
      if (vol.revision === null || vol.revision === undefined) continue;
      volumes.push({ ...vol, host, place: data.place, rowKey: unusedRowKey(host, vol.name) });
    }
  }

  const byDesc = (getter) => (a, b) => {
    const av = getter(a);
    const bv = getter(b);
    const aOk = isNum(av);
    const bOk = isNum(bv);
    if (aOk && bOk) return bv - av;
    if (aOk) return -1;
    if (bOk) return 1;
    return String(a.host).localeCompare(String(b.host));
  };

  images.sort(byDesc((r) => r.own));
  volumes.sort(byDesc((r) => r.bytes));

  return { images, volumes };
}

// Group selected images by host so removal sends one POST per host (capped at 200 per host).
export function groupImagesByHost(items) {
  const map = new Map();
  for (const img of items || []) {
    if (!img?.host) continue;
    let list = map.get(img.host);
    if (!list) {
      list = [];
      map.set(img.host, list);
    }
    if (list.length < MAX_IMAGES_PER_REMOVE) list.push(img);
  }
  return map;
}

// Build exact remove payload matching what the user saw. `place` is the machine it was seen on.
export function buildRemovePayload(kind, items) {
  const place = items?.[0]?.place;
  if (kind === 'images') {
    return {
      kind: 'images',
      place,
      items: (items || []).slice(0, MAX_IMAGES_PER_REMOVE).map((img) => ({
        id: img.id,
        revision: img.revision,
      })),
    };
  }
  if (kind === 'volumes') {
    const v = items?.[0];
    return {
      kind: 'volumes',
      place,
      items: v ? [{ name: v.name, revision: v.revision }] : [],
    };
  }
  throw new Error(`Unsupported unused kind: ${kind}`);
}

// Validate JSON response from POST /unused/remove so truncated HTTP 200 (`null`) is never reported as success.
export function parseRemoveResult(res) {
  if (!res || typeof res !== 'object' || !Array.isArray(res.removed) || !Array.isArray(res.failed)) {
    return { ok: false, removed: [], failed: [] };
  }
  return { ok: true, removed: res.removed, failed: res.failed };
}

export function hostActiveOperation(overview, host) {
  if (!overview?.docker || !host) return null;
  for (const c of overview.docker) {
    if (c.host === host && c.operation && !c.operation.outcome) {
      return c.operation;
    }
  }
  return null;
}

export function isUncertainRemoveError(err) {
  const status = err?.status;
  if (!status) return true;
  return status === 502 || status === 503 || status === 504 || status === 408 || status >= 500;
}
