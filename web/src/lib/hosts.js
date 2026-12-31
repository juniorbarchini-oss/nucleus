// The cards of the first page: one for each machine, all with the same parts.
import { appImageLabel, dockerImageLabel, dockerTone, fmtOpKind, isManageOnly, isNum, newVersion, pctOf } from './format.js';
import { ociAppKey, ociAppPath, ociReviewPath } from './servers.js';
import { canSelfUpdate } from './version.js';

const HIGH = 90;
const sum = (values) => { const known = values.filter(isNum); return known.length ? known.reduce((a, b) => a + b, 0) : null; };

// Whether an update can be done from here. What could not be known is let through: the review says it.
export const canUpdate = (app) => Boolean(app.update) && !app.operation && (app.kind === 'docker'
  ? (!app.self || canSelfUpdate(app)) && !app.update.blocked?.length
  : Boolean(app.listed && app.allowed) && !isManageOnly(app));
export const byHand = (app) => (app.kind === 'docker' && app.update?.blocked?.length ? app.update.blocked.map((b) => b.message) : null);

// Whether this container has a registry tag worth checking for a newer version.
export const canCheckUpdates = (app) => {
  if (!app || !app.image || !app.tag || String(app.image).includes('@')) return false;
  if (app.kind === 'docker') return !app.built && !String(app.image).startsWith('localhost/');
  return Boolean(app.listed) && !isManageOnly(app);
};

// Interpret POST /api/versions/check response for a single container after re-reading it.
export function checkOneResult(res, app) {
  const entry = Array.isArray(res?.checked) ? res.checked[0] : null;
  if (entry?.error) return { kind: 'error', message: entry.error };
  if (app?.checkError) return { kind: 'error', message: app.checkError };
  if (!entry || !app) return { kind: 'error', message: 'There was no answer about this app. Try again.' };
  if (app.update) return { kind: 'found', message: null };
  return { kind: 'up-to-date', message: 'Up to date.' };
}

function ociRow(app) {
  const off = app.status !== 'running';
  return {
    app, kind: 'oci', key: ociAppKey(app.server, app.vmid), name: app.name, id: app.vmid, to: ociAppPath(app.server, app.vmid), review: ociReviewPath(app.server, app.vmid),
    label: appImageLabel(app).replace(/^docker\.io\/(library\/)?/, ''), place: app.ip || null, url: app.url || null, tone: off ? 'off' : 'good', state: app.status || 'unknown', off,
    memory: app.memory || {}, cpu: app.cpu, can: canUpdate(app), hand: null, news: app.update ? `${app.update.tag} available` : null,
  };
}

function dockerRow(app) {
  return {
    app, kind: 'docker', key: `docker/${app.host}/${app.name}`, name: app.name, id: null, to: `/docker/${app.host}/${app.name}`, review: `/docker/${app.host}/${app.name}/review`,
    label: dockerImageLabel(app), place: app.ports?.map((p) => p.public).join(', ') || null, url: null, tone: dockerTone(app),
    state: `${app.status}${app.health && app.health !== 'healthy' ? `, ${app.health}` : ''}`, off: app.status === 'stopped',
    memory: app.memory || {}, cpu: app.cpu, can: canUpdate(app), hand: byHand(app), news: app.update ? newVersion(app) : null,
  };
}

// What a person should look at, the worst first.
export function attention({ error, storages, memory, rows }) {
  const found = [];
  const add = (rank, tone, text, note, to = null) => found.push({ rank, tone, text, note, to });
  if (error) add(0, 'bad', error, 'no answer');
  for (const { app, name, to, tone, off, state, can, news } of rows) {
    if (app.operation?.outcome === 'needs-attention') add(1, 'bad', name, `${fmtOpKind(app.operation.kind)} needs you`, `/operations/${app.operation.id}`);
    if (tone === 'bad') add(2, 'bad', name, state, to);
    for (const disk of app.disks || []) if (pctOf(disk.used, disk.total) >= HIGH) add(3, 'bad', `${name} ${disk.path}`, `${Math.round(pctOf(disk.used, disk.total))}% full`, to);
    if (off) add(5, 'off', name, 'stopped', to);
    else if (tone === 'warn') add(4, 'warn', name, state, to);
    if (can) add(6, 'warn', name, news, to);
  }
  for (const s of storages) if (pctOf(s.used, s.total) >= HIGH) add(3, 'bad', `Storage ${s.name}`, `${Math.round(pctOf(s.used, s.total))}% full`, '/resources');
  if (pctOf(memory?.used, memory?.total) >= HIGH) add(3, 'bad', 'Memory', `${Math.round(pctOf(memory.used, memory.total))}% used`, '/resources');
  return found.sort((a, b) => a.rank - b.rank);
}

const ORDER = {
  name: (a, b) => a.name.localeCompare(b.name),
  memory: (a, b) => (b.memory.used ?? -1) - (a.memory.used ?? -1) || ORDER.name(a, b),
  cpu: (a, b) => (b.cpu ?? -1) - (a.cpu ?? -1) || ORDER.name(a, b),
};

// The containers of one Compose project go together when there is more than one.
export function entriesOf(rows, sort = 'memory') {
  const order = ORDER[sort] || ORDER.memory;
  const projects = new Map();
  for (const row of rows) {
    const key = row.app.project ? `project ${row.app.project}` : row.key;
    if (!projects.has(key)) projects.set(key, []);
    projects.get(key).push(row);
  }
  return [...projects].map(([key, list]) => {
    const parts = list.sort(order);
    if (parts.length === 1) return parts[0];
    const running = parts.filter((r) => r.app.status === 'running').length;
    return {
      key: `${parts[0].app.host}/${key}`, group: true, name: parts[0].app.project, kind: parts[0].kind, parts, running,
      tone: parts.some((r) => r.tone === 'bad') ? 'bad' : !running ? 'off' : parts.every((r) => r.tone === 'good') ? 'good' : 'warn',
      busy: parts.some((r) => r.app.operation), updates: parts.filter((r) => r.can).length,
      memory: { used: sum(parts.map((r) => r.memory.used)) }, cpu: sum(parts.map((r) => r.cpu)),
    };
  }).sort(order);
}

function card({ name, kind, system, error, asOf, machine, rows }) {
  const storages = machine?.storages || [];
  return {
    key: `${kind}/${name}`, name, kind, system, error, asOf, uptime: machine?.uptime ?? null, cpu: machine?.cpu ?? null, cores: machine?.cores ?? null,
    memory: machine?.memory || { used: null, total: null }, storage: { used: sum(storages.map((s) => s.used)), total: sum(storages.map((s) => s.total)) }, storages, rows,
    running: rows.filter((r) => r.app.status === 'running').length, stopped: rows.filter((r) => r.off).length, updates: rows.filter((r) => r.can).length,
    attention: attention({ error, storages, memory: machine?.memory, rows }),
  };
}

export function hostCards(overview) {
  if (!overview) return [];
  const { servers = [], apps = [], docker = [], sources = {} } = overview;
  const cards = [];
  for (const s of servers) {
    const pair = sources.proxmox?.[s.id] || {};
    const failed = pair.proxmox?.error ? pair.proxmox : pair.host?.error ? pair.host : null;
    cards.push(card({
      name: s.name, kind: 'oci', system: `Proxmox VE ${s.version || ''}`.trim(), error: failed?.error || null, asOf: (failed || pair.proxmox)?.asOf ?? null,
      machine: { ...(s.host || {}), uptime: s.uptime }, rows: apps.filter((a) => a.server === s.id).map(ociRow),
    }));
    cards[cards.length - 1].key = `oci/${s.id}`;
  }
  for (const name of Object.keys(sources.docker || {}).sort()) {
    const { error, asOf, machine } = sources.docker[name];
    cards.push(card({ name, kind: 'docker', system: machine?.os?.replace(/ GNU\/Linux| \(.*\)/g, '') || 'Docker host', error, asOf, machine, rows: docker.filter((a) => a.host === name).map(dockerRow) }));
  }
  return cards;
}

// The figures of a card stay whole; only its list is filtered.
export function filterCards(cards, { query = '', kind = 'all' } = {}) {
  const word = query.trim().toLowerCase();
  const fits = (card, row) => [card.name, row.name, row.label, row.app.image, row.place, row.id, row.app.project].some((v) => String(v ?? '').toLowerCase().includes(word));
  return cards.filter((c) => kind === 'all' || c.kind === kind)
    .map((c) => ({ ...c, shown: word ? c.rows.filter((r) => fits(c, r)) : c.rows }))
    .filter((c) => !word || c.shown.length);
}

export function totalsOf(cards) {
  const add = (pick) => cards.reduce((n, c) => n + pick(c), 0);
  return { containers: add((c) => c.rows.length), running: add((c) => c.running), stopped: add((c) => c.stopped), updates: add((c) => c.updates), hosts: cards.length, online: cards.filter((c) => !c.error).length };
}
