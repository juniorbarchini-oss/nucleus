// Server identity helpers. Colors and icons are derived purely from server kind and order,
// never from hardcoded hostnames.
// Internal and route identity always includes server kind and ID: `proxmox/<id>` or `docker/<name>`,
// matching the Storage API contract (docs/api.md).
import { DASH, fmtBytes, fmtCpu, isNum, pctOf, pctTone } from './format.js';
import { byHand, canUpdate } from './hosts.js';

export const SLOW_WINDOW_MS = 60_000;

function parseIsoMs(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

// Compute effective source error/late/offline, expiring Slow → Offline 1 minute after asOf
// even if no new overview messages arrive.
export function effectiveSourceState(src, nowMs = Date.now()) {
  const error = src?.error || null;
  const asOfMs = parseIsoMs(src?.asOf);
  const expired = Boolean(error && src?.late && asOfMs !== null && isNum(nowMs) && (nowMs - asOfMs) >= SLOW_WINDOW_MS);
  const late = Boolean(error && src?.late && !expired);
  const offline = Boolean(error && !late);
  return { error, late, offline, expired };
}

// Earliest remaining milliseconds until any currently "slow" source expires to Offline, or null.
export function nextSlowExpiryMs(overview, nowMs = Date.now()) {
  if (!overview?.sources) return null;
  const candidates = [
    ...Object.values(overview.sources.proxmox || {}).flatMap((src) => [src?.proxmox, src?.host]),
    ...Object.values(overview.sources.docker || {}),
  ];
  let earliest = null;
  for (const src of candidates) {
    if (!src?.error || !src?.late) continue;
    const asOfMs = parseIsoMs(src.asOf);
    if (asOfMs === null) continue;
    const remain = (asOfMs + SLOW_WINDOW_MS) - nowMs;
    if (remain <= 0) continue;
    if (earliest === null || remain < earliest) earliest = remain;
  }
  return earliest;
}

export const SLOT_NAMES = ['ember', 'teal', 'blue', 'plum', 'amber'];
// 12 visually distinct hues tuned for both light and dark modes (defined in pages.css).
export const APP_COLORS = Array.from({ length: 12 }, (_, i) => `var(--pal-${i})`);

// Assign strictly unique colors to ordered keys within a scope (no collisions up to 12 items).
export function assignPalette(keys) {
  const map = new Map();
  let idx = 0;
  for (const key of keys) {
    if (key === null || key === undefined || map.has(key)) continue;
    map.set(key, APP_COLORS[idx % APP_COLORS.length]);
    idx += 1;
  }
  return map;
}

// Identify bar segments that share the exact same color as the immediately preceding
// non-gray segment, so the UI can visually separate neighbors with a border/shade
// WITHOUT changing the app's identifying color in bars, legends, or tables.
export function barSegmentSeparators(segments, colorMap) {
  const sep = new Set();
  let prev = null;
  for (const seg of segments || []) {
    if (seg.kind === 'internal' || seg.kind === 'containers') {
      prev = null;
      continue;
    }
    const color = colorMap.get(seg.key) || null;
    if (color && prev && color === prev) {
      sep.add(seg.key);
    }
    prev = color;
  }
  return sep;
}

export function storageIdOf(kind, id) {
  if (kind === 'oci' || kind === 'proxmox') {
    const clean = typeof id === 'string' && id.startsWith('proxmox/') ? id.slice(8) : id;
    return clean ? `proxmox/${clean}` : 'proxmox';
  }
  const clean = typeof id === 'string' && id.startsWith('docker/') ? id.slice(7) : id;
  return `docker/${clean}`;
}

export function proxmoxIdFromStorageId(id) {
  if (typeof id === 'string' && id.startsWith('proxmox/')) return id.slice(8) || null;
  return null;
}

export function ociAppKey(server, vmid) {
  return `oci/${server}/${vmid}`;
}

export function ociAppPath(server, vmid) {
  return `/servers/proxmox/${encodeURIComponent(server)}/apps/${encodeURIComponent(vmid)}`;
}

export function ociReviewPath(server, vmid) {
  return `/servers/proxmox/${encodeURIComponent(server)}/apps/${encodeURIComponent(vmid)}/review`;
}

export function serverBasePath(kindOrId, name) {
  if (typeof kindOrId === 'string' && kindOrId.startsWith('proxmox/')) {
    return `/servers/proxmox/${encodeURIComponent(kindOrId.slice(8))}`;
  }
  if (kindOrId === 'proxmox' || kindOrId === 'oci') {
    return name ? `/servers/proxmox/${encodeURIComponent(name)}` : '/servers/proxmox';
  }
  if (typeof kindOrId === 'string' && kindOrId.startsWith('docker/')) {
    return `/servers/docker/${encodeURIComponent(kindOrId.slice(7))}`;
  }
  return `/servers/docker/${encodeURIComponent(name)}`;
}

// Deterministic color slot by kind and sorted order: first Proxmox takes ember (0),
// Docker hosts cycle through teal (1), blue (2), plum (3), amber (4).
// Additional Proxmox servers take slots from the end (amber, plum, blue, teal) to stay distinct.
export function slotForServer(kind, index = 0) {
  if (kind === 'oci' || kind === 'proxmox') {
    if (index <= 0) return 0;
    return SLOT_NAMES.length - 1 - ((index - 1) % (SLOT_NAMES.length - 1));
  }
  return 1 + (index % (SLOT_NAMES.length - 1));
}

export function iconKeyForServer(kind, dockerIndex = 0) {
  if (kind === 'oci' || kind === 'proxmox') return 'rack';
  const keys = ['server', 'layers', 'database', 'box'];
  return keys[dockerIndex % keys.length];
}

export function colorForKey(key) {
  const s = String(key || '');
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = ((h * 31) + s.charCodeAt(i)) >>> 0;
  return APP_COLORS[h % APP_COLORS.length];
}

// Tagged owner key so a Compose stack and a standalone container with the same name never collide.
export function dockerOwnerKey(project, containerName) {
  return project ? `stack/${project}` : `container/${containerName}`;
}

// Stable per-server color map sorted strictly by identity/name (independent of sizes or page).
export function serverAppColorMap(entry) {
  if (!entry) return new Map();
  if (entry.kind === 'oci') {
    const keys = [...(entry.apps || [])]
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')) || Number(a.vmid) - Number(b.vmid))
      .map((a) => `oci/${a.vmid}`);
    return assignPalette(keys);
  }
  const seen = new Set();
  const keys = [];
  for (const c of entry.apps || []) {
    const k = dockerOwnerKey(c.project, c.name);
    if (!seen.has(k)) {
      seen.add(k);
      keys.push(k);
    }
  }
  keys.sort((a, b) => a.localeCompare(b));
  return assignPalette(keys);
}

// Stable per-stack color map sorted strictly by container name and folder/image source.
export function stackItemColorMap(members = [], sharedFolders = [], sharedImages = [], largeSoloData = []) {
  const keys = [
    ...members.map((m) => `c:${m.name}`).sort((a, b) => a.localeCompare(b)),
    ...sharedFolders.map((sf) => `sf:${sf.source}`).sort((a, b) => a.localeCompare(b)),
    ...sharedImages.map((si) => `si:${si.source}`).sort((a, b) => a.localeCompare(b)),
    ...largeSoloData.map((lf) => `lf:${lf.source}`).sort((a, b) => a.localeCompare(b)),
  ];
  return assignPalette(keys);
}

// Single canonical color lookup for an app, stack, or container on a server.
// Ensures Storage, Apps, Stack, Detail, Docker, Updates, and Activity always agree.
export function resolveAppColor(entry, target, fallback = 'var(--other-bar)') {
  if (!entry || !target) return fallback;
  if (typeof target === 'string') {
    return serverAppColorMap(entry).get(target) || fallback;
  }
  if (target.kind === 'oci' || entry.kind === 'oci') {
    const vmid = target.vmid;
    if (vmid !== null && vmid !== undefined) {
      return serverAppColorMap(entry).get(`oci/${vmid}`) || fallback;
    }
    return fallback;
  }
  // Docker: stack header swatch, standalone container swatch, or container-within-stack swatch.
  const project = target.project ?? null;
  if (target.isStack && project) {
    return serverAppColorMap(entry).get(`stack/${project}`) || fallback;
  }
  const name = target.name;
  if (!name) return fallback;
  const live = (entry.apps || []).find((c) => c.name === name);
  const resolvedProject = project ?? live?.project ?? null;
  if (resolvedProject) {
    const members = (entry.apps || []).filter((c) => c.project === resolvedProject);
    return stackItemColorMap(members).get(`c:${name}`) || fallback;
  }
  if (live) {
    return serverAppColorMap(entry).get(`container/${name}`) || fallback;
  }
  return fallback;
}

// Queue items shown in Updates: everything except completed good 'updated' outcomes.
// Keeps waiting, running, skipped, refused, rolled-back, untouched, and needs-attention.
export function activeQueueItems(queue) {
  if (!Array.isArray(queue)) return [];
  return queue.filter((q) => q && q.state && q.state !== 'updated');
}

export function buildServerEntries(overview, storageData = null, nowMs = Date.now()) {
  if (!overview) return [];
  const storageMap = new Map((storageData?.servers || []).map((s) => [s.id, s]));
  const entries = [];
  const { servers = [], apps = [], docker = [], sources = {} } = overview;

  servers.forEach((srv, pveIdx) => {
    const srcPair = sources.proxmox?.[srv.id] || {};
    const pveSrc = srcPair.proxmox || {};
    const hostSrc = srcPair.host || {};
    const pveState = effectiveSourceState(pveSrc, nowMs);
    const hostState = effectiveSourceState(hostSrc, nowMs);
    const sid = storageIdOf('oci', srv.id);
    const path = serverBasePath(sid);
    const st = storageMap.get(sid) || null;
    const host = srv.host || null;
    const storages = host?.storages || [];
    const srvApps = apps.filter((a) => a.server === srv.id);
    const hasStorageDisk = Boolean(st && isNum(st.used) && st.used >= 0 && isNum(st.total) && st.total > 0);
    entries.push({
      id: sid,
      serverId: srv.id,
      storageId: sid,
      path,
      kind: 'oci',
      name: srv.name,
      label: `Proxmox VE ${srv.version || ''}`.trim(),
      slot: slotForServer('oci', pveIdx),
      iconKey: iconKeyForServer('oci', pveIdx),
      error: pveState.error,
      late: pveState.late,
      offline: pveState.offline,
      hostError: hostState.error,
      hostLate: hostState.late,
      hostOffline: hostState.offline,
      hostAsOf: hostSrc.asOf ?? null,
      asOf: pveSrc.asOf ?? null,
      machineAt: pveSrc.asOf ?? null,
      storageAt: st?.at ?? null,
      diskSource: hasStorageDisk ? 'storage' : (storages.length ? 'live' : null),
      diskAt: hasStorageDisk ? (st?.at ?? null) : (pveSrc.asOf ?? null),
      uptime: srv.uptime ?? null,
      cpu: host?.cpu ?? null,
      cores: host?.cores ?? null,
      memory: host?.memory || { used: null, total: null },
      storages,
      storage: st,
      apps: srvApps,
      running: srvApps.filter((a) => a.status === 'running').length,
      stopped: srvApps.filter((a) => a.status !== 'running').length,
      total: srvApps.length,
      updates: srvApps.filter((a) => canUpdate(a)).length,
      manualUpdates: 0,
      problems: problemsForOci(srvApps, pveState.error, pveState.late, hostState.error, hostState.late, storages, host?.memory, srv.id, srv.name, path),
    });
  });

  const dockerHosts = Object.keys(sources.docker || {}).sort();
  dockerHosts.forEach((name, idx) => {
    const src = sources.docker[name] || {};
    const machine = src.machine || null;
    const state = effectiveSourceState(src, nowMs);
    const sid = storageIdOf('docker', name);
    const path = serverBasePath(sid);
    const st = storageMap.get(sid) || null;
    const mine = docker.filter((c) => c.host === name);
    const storages = machine?.storages || [];
    const hasStorageDisk = Boolean(st && isNum(st.used) && st.used >= 0 && isNum(st.total) && st.total > 0);
    // Use tagged keys so a standalone container and a Compose stack with the same name count separately.
    const stacks = new Set(mine.map((c) => dockerOwnerKey(c.project, c.name))).size;
    entries.push({
      id: sid,
      storageId: sid,
      path,
      kind: 'docker',
      name,
      label: machine?.os ? machine.os.replace(/ GNU\/Linux| \(.*\)/g, '') : 'Docker host',
      slot: slotForServer('docker', idx),
      iconKey: iconKeyForServer('docker', idx),
      error: state.error,
      late: state.late,
      offline: state.offline,
      hostError: null,
      hostLate: false,
      hostOffline: false,
      hostAsOf: null,
      asOf: src.asOf ?? null,
      machineAt: src.machineAt ?? null,
      storageAt: st?.at ?? null,
      diskSource: hasStorageDisk ? 'storage' : (storages.length ? 'live' : null),
      diskAt: hasStorageDisk ? (st?.at ?? null) : (src.machineAt ?? null),
      uptime: machine?.uptime ?? null,
      cpu: machine?.cpu ?? null,
      cores: machine?.cores ?? null,
      memory: machine?.memory || { used: null, total: null },
      storages,
      storage: st,
      apps: mine,
      stacks,
      running: mine.filter((c) => c.status === 'running').length,
      stopped: mine.filter((c) => c.status === 'stopped').length,
      total: mine.length,
      updates: mine.filter((a) => canUpdate(a)).length,
      manualUpdates: mine.filter((c) => byHand(c)?.length > 0).length,
      problems: problemsForDocker(mine, state.error, state.late, storages, machine?.memory, name, path),
    });
  });

  return entries;
}

const DISK_HIGH_PCT = 90;

function problemsForOci(apps, pveError, pveLate, hostError, hostLate, storages, memory, serverId, serverName, serverPath) {
  const found = [];
  if (pveError && !pveLate) {
    found.push({ severity: 'bad', title: `${serverName} is not answering`, detail: pveError, to: serverPath });
  } else if (pveError && pveLate) {
    found.push({ severity: 'warn', title: `${serverName} is slow to answer`, detail: pveError, to: serverPath });
  }
  if (hostError) {
    found.push({
      severity: 'warn',
      title: hostLate ? `${serverName} console helper slow` : `${serverName} console helper not answering`,
      detail: hostError,
      to: serverPath,
    });
  }
  for (const a of apps) {
    if (a.operation?.outcome === 'needs-attention') {
      found.push({ severity: 'bad', title: `${a.name} needs attention`, detail: serverName, to: `/operations/${a.operation.id}` });
    }
    for (const d of a.disks || []) {
      const pct = pctOf(d.used, d.total);
      if (isNum(pct) && pct >= DISK_HIGH_PCT) {
        found.push({ severity: 'bad', title: `${a.name} ${d.path} ${Math.round(pct)}% full`, detail: serverName, to: ociAppPath(serverId, a.vmid) });
      }
    }
  }
  for (const s of storages || []) {
    const pct = pctOf(s.used, s.total);
    if (isNum(pct) && pct >= DISK_HIGH_PCT) {
      found.push({ severity: 'bad', title: `Storage ${s.name} ${Math.round(pct)}% full`, detail: serverName, to: `${serverPath}/storage` });
    }
  }
  const memPct = pctOf(memory?.used, memory?.total);
  if (isNum(memPct) && memPct >= DISK_HIGH_PCT) {
    found.push({ severity: 'bad', title: `Memory ${Math.round(memPct)}% used`, detail: serverName, to: '/resources' });
  }
  return found;
}

function problemsForDocker(containers, serverError, serverLate, storages, memory, hostName, serverPath) {
  const found = [];
  if (serverError && !serverLate) {
    found.push({ severity: 'bad', title: `${hostName} is not answering`, detail: serverError, to: serverPath });
  } else if (serverError && serverLate) {
    found.push({ severity: 'warn', title: `${hostName} is slow to answer`, detail: serverError, to: serverPath });
  }
  for (const c of containers) {
    if (c.operation?.outcome === 'needs-attention') {
      found.push({ severity: 'bad', title: `${c.name} needs attention`, detail: hostName, to: `/operations/${c.operation.id}` });
    }
    if (c.health === 'unhealthy') {
      found.push({ severity: 'bad', title: `${c.name} unhealthy`, detail: hostName, to: `/docker/${encodeURIComponent(hostName)}/${encodeURIComponent(c.name)}` });
    }
  }
  for (const s of storages || []) {
    const pct = pctOf(s.used, s.total);
    if (isNum(pct) && pct >= DISK_HIGH_PCT) {
      found.push({ severity: 'bad', title: `Disk ${s.name} ${Math.round(pct)}% full`, detail: hostName, to: `${serverPath}/storage` });
    }
  }
  const memPct = pctOf(memory?.used, memory?.total);
  if (isNum(memPct) && memPct >= DISK_HIGH_PCT) {
    found.push({ severity: 'bad', title: `Memory ${Math.round(memPct)}% used`, detail: hostName, to: '/resources' });
  }
  return found;
}

export function serverIssueCount(overview, serverName, kind) {
  const sid = storageIdOf(kind, serverName);
  const found = buildServerEntries(overview).find((e) => e.id === sid);
  if (!found) return 0;
  return found.problems.filter((p) => p.severity === 'bad').length;
}

// Resolve disk used/total strictly from a single source with complete valid pairs.
// Never coerces missing values to 0 and never mixes numerator/denominator across sources.
function resolveServerDisk(server) {
  const st = server?.storage;
  if (st && isNum(st.used) && st.used >= 0 && isNum(st.total) && st.total > 0) {
    return { used: st.used, total: st.total };
  }
  const rows = server?.storages;
  if (!Array.isArray(rows) || !rows.length) {
    return { used: null, total: null };
  }
  let used = 0;
  let total = 0;
  for (const row of rows) {
    if (!isNum(row?.used) || row.used < 0 || !isNum(row?.total) || row.total <= 0) {
      return { used: null, total: null };
    }
    used += row.used;
    total += row.total;
  }
  return { used, total };
}

function gaugeFromPct(pct, valueText, detail = null) {
  if (!isNum(pct)) {
    return { pct: null, valueText: DASH, tone: '', detail: null };
  }
  const clamped = Math.max(0, Math.min(100, pct));
  // Compute tone from the displayed rounded percentage so "75%" is always warn and "90%" is always bad.
  const displayPct = clamped >= 10 ? Math.round(clamped) : clamped;
  return { pct: clamped, valueText, tone: pctTone(displayPct), detail };
}

export function serverGaugeData(server) {
  // Only clear gauges when the server itself is offline (error && !late, or slow window expired).
  // Slow (`late: true` within 60s) and Proxmox host-helper-only errors keep live/last-known gauges.
  const isOffline = Boolean(server?.offline ?? (server?.error && !server?.late));
  if (!server || isOffline) {
    return {
      cpu: { pct: null, valueText: DASH, tone: '', detail: null },
      ram: { pct: null, valueText: DASH, tone: '', detail: null },
      disk: { pct: null, valueText: DASH, tone: '', detail: null },
    };
  }

  const cpuPct = isNum(server.cpu) && server.cpu >= 0 ? server.cpu * 100 : null;
  const cpuDetail = isNum(server.cores) ? `${server.cores} cores` : null;

  const memUsed = isNum(server.memory?.used) && server.memory.used >= 0 ? server.memory.used : null;
  const memTotal = isNum(server.memory?.total) && server.memory.total > 0 ? server.memory.total : null;
  const memPct = memUsed !== null && memTotal !== null ? pctOf(memUsed, memTotal) : null;
  const memDetail = memPct !== null ? { used: memUsed, total: memTotal, text: `${fmtBytes(memUsed)} / ${fmtBytes(memTotal)}` } : null;

  const disk = resolveServerDisk(server);
  const diskPct = disk.used !== null && disk.total !== null ? pctOf(disk.used, disk.total) : null;
  const diskDetail = diskPct !== null ? { used: disk.used, total: disk.total, text: `${fmtBytes(disk.used)} / ${fmtBytes(disk.total)}` } : null;

  return {
    cpu: gaugeFromPct(cpuPct, cpuPct !== null ? fmtCpu(server.cpu) : DASH, cpuDetail),
    ram: gaugeFromPct(memPct, memPct !== null ? `${Math.round(memPct)}%` : DASH, memDetail),
    disk: gaugeFromPct(diskPct, diskPct !== null ? `${Math.round(diskPct)}%` : DASH, diskDetail),
  };
}
