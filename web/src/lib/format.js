import { APP_NAME } from './brand.js';
import { systemOpFromId, systemPath } from './systems.js';

// Safe formatting helpers. null/undefined/NaN always render as "—", never 0.

export const DASH = '—';

export function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

export function fmtBytes(bytes, digits = 1) {
  if (!isNum(bytes) || bytes < 0) return DASH;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let val = bytes / 1024;
  let u = 0;
  while (val >= 1024 && u < units.length - 1) {
    val /= 1024;
    u++;
  }
  const d = val >= 100 ? 0 : digits;
  return `${val.toFixed(d)} ${units[u]}`;
}

export function fmtBytesPair(used, total) {
  if (!isNum(used) || !isNum(total)) return `${fmtBytes(used)} / ${fmtBytes(total)}`;
  if (total >= 1024 ** 3) {
    return `${(used / 1024 ** 3).toFixed(1)} / ${(total / 1024 ** 3).toFixed(1)} GiB`;
  }
  const uMiB = used / 1024 ** 2;
  const tMiB = total / 1024 ** 2;
  const uStr = uMiB < 10 ? uMiB.toFixed(1) : uMiB < 100 ? uMiB.toFixed(1) : Math.round(uMiB).toString();
  const tStr = tMiB < 100 ? tMiB.toFixed(1) : Math.round(tMiB).toString();
  return `${uStr} / ${tStr} MiB`;
}

export function fmtRate(bytesPerSec) {
  if (!isNum(bytesPerSec) || bytesPerSec < 0) return DASH;
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`;
  const k = bytesPerSec / 1024;
  if (k < 1024) return `${k >= 100 ? Math.round(k) : k.toFixed(1)} KB/s`;
  return `${(k / 1024).toFixed(2)} MB/s`;
}

export function fmtCpu(cpu01) {
  if (!isNum(cpu01) || cpu01 < 0) return DASH;
  const pct = cpu01 * 100;
  return `${pct >= 10 ? pct.toFixed(0) : pct.toFixed(1)}%`;
}

export function pctOf(used, total) {
  if (!isNum(used) || !isNum(total) || total <= 0) return null;
  return Math.max(0, Math.min(100, (used / total) * 100));
}

export const PCT_WARN = 75;
export const PCT_BAD = 90;

export function pctTone(pct) {
  if (!isNum(pct)) return '';
  if (pct >= PCT_BAD) return 'bad';
  if (pct >= PCT_WARN) return 'warn';
  return 'ok';
}

export function fmtUptime(seconds) {
  if (!isNum(seconds) || seconds < 0) return DASH;
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d} day${d === 1 ? '' : 's'}`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function fmtDurationSec(sec) {
  if (!isNum(sec) || sec < 0) return DASH;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return m > 0 ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
}

export const WAIT_SHOW_SECONDS = 5;
export function fmtWaitSeconds(startedAt, now = Date.now()) {
  if (!isNum(startedAt) || !isNum(now)) return '';
  const elapsed = Math.floor((now - startedAt) / 1000);
  if (elapsed < WAIT_SHOW_SECONDS) return '';
  return fmtDurationSec(elapsed);
}

export function fmtTime(iso) {
  if (!iso) return DASH;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function fmtClock(iso) {
  if (!iso) return DASH;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleTimeString(undefined, { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function fmtChartLabel(iso, range) {
  if (!iso) return DASH;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  if (range === 'week' || range === 'month') {
    return d.toLocaleDateString(undefined, { month: 'short', day: '2-digit' });
  }
  return d.toLocaleTimeString(undefined, { hour12: false, hour: '2-digit', minute: '2-digit' });
}

export function fmtChartTooltipTime(iso, range) {
  if (!iso) return DASH;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  if (range === 'week' || range === 'month') {
    return d.toLocaleString(undefined, { month: 'short', day: '2-digit', hour12: false, hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleTimeString(undefined, { hour12: false, hour: '2-digit', minute: '2-digit' });
}

export function shortDigest(digest) {
  if (!digest) return DASH;
  const s = String(digest);
  if (s.length <= 24) return s;
  return `${s.slice(0, 15)}…${s.slice(-6)}`;
}

export function orDash(v) {
  if (v === null || v === undefined || v === '') return DASH;
  return String(v);
}

export function isManageOnly(app) {
  return Boolean(app?.listed && !app.image);
}

export function appImageLabel(app) {
  if (!app?.listed) return `Not managed by ${APP_NAME}`;
  if (!app.image) return 'No registry image · Manage only';
  return `${app.image}:${orDash(app.tag)}`;
}

export function fmtHealth(health) {
  if (!health?.type) return DASH;
  if (health.type === 'http') return `http: ${orDash(health.url)}`;
  if (health.type === 'tcp') return `tcp: ${orDash(health.host)}:${orDash(health.port)}`;
  if (health.type === 'running') return 'running';
  return String(health.type);
}

export const OP_STEPS = {
  update: ['check', 'image', 'stage', 'stop', 'backup', 'snapshot', 'sync', 'configure', 'start', 'health', 'commit', 'cleanup'],
  rollback: ['check', 'stage', 'stop', 'backup', 'snapshot', 'sync', 'configure', 'start', 'health', 'commit', 'cleanup'],
  variables: ['check', 'stop', 'backup', 'snapshot', 'configure', 'start', 'health', 'commit', 'cleanup'],
  create: ['check', 'image', 'create', 'variables', 'start', 'health', 'publish', 'cleanup'],
  delete: ['check', 'backup', 'destroy', 'cleanup'],
  'docker-update': ['checking', 'pulling', 'stopping', 'saving', 'saved', 'writing', 'starting', 'testing', 'tidying'],
  'docker-rollback': ['checking', 'pulling', 'stopping', 'saving', 'saved', 'writing', 'restoring', 'starting', 'testing', 'tidying'],
  'system-update': ['install'],
  'system-restart': ['restart'],
};

export const DOWNTIME_STEPS = new Set([
  'stop', 'backup', 'snapshot', 'sync', 'configure', 'start', 'variables',
  'stopping', 'saving', 'saved', 'writing', 'restoring', 'starting', 'undoing', 'undo-restoring',
]);
// Steps that only appear when something did not go well.
export const RETURN_STEPS = ['rollback', 'remove', 'undoing', 'undo-restoring'];

// Where an operation happens, in words and as a page.
export const placeOfOp = (op) => (
  op.system
    ? systemOpFromId(op.system)
    : op.app
      ? `${op.app.host}${op.app.name ? ` / ${op.app.name}` : ''}`
      : `${op.server ? `${op.server} · ` : ''}CT ${op.vmid}`
);
export const pageOfOp = (op) => (
  op.system
    ? systemPath(op.system)
    : op.app
      ? (op.app.name ? `/docker/${encodeURIComponent(op.app.host)}/${encodeURIComponent(op.app.name)}` : null)
      : (op.server ? `/servers/proxmox/${encodeURIComponent(op.server)}/apps/${encodeURIComponent(op.vmid)}` : null)
);

// Seconds without the app, or null if it was never off. It may go off twice, when a version is undone.
export function offlineTime(op, events, now) {
  if (op.kind === 'system-update') return { offline: false, seconds: null };
  let since = null;
  let total = null;
  for (const e of events) {
    const t = Date.parse(e.t);
    if (Number.isNaN(t)) continue;
    const off = e.kind !== 'end' && (
      op.kind === 'system-restart'
        ? e.step === 'restart'
        : op.app
          ? DOWNTIME_STEPS.has(e.step)
          : DOWNTIME_STEPS.has(e.step) && e.step !== 'start'
    );
    if (off && since === null) since = t;
    if (!off && since !== null) { total = (total ?? 0) + t - since; since = null; }
  }
  const offline = since !== null && !op.outcome;
  if (offline) total = (total ?? 0) + Math.max(0, now - since);
  return { offline, seconds: total === null ? null : total / 1000 };
}


export const OUTCOME_TONE = {
  updated: 'good',
  restarted: 'good',
  restored: 'good',
  changed: 'good',
  created: 'good',
  deleted: 'warn',
  untouched: 'info',
  'rolled-back': 'warn',
  reverted: 'warn',
  removed: 'warn',
  failed: 'bad',
  'needs-attention': 'bad',
  refused: 'bad',
  skipped: 'info',
};

export const OP_KIND_LABEL = {
  update: 'Update',
  rollback: 'Rollback',
  'docker-update': 'Update',
  'docker-rollback': 'Rollback',
  'system-update': 'System update',
  'system-restart': 'Restart',
  variables: 'Variables',
  create: 'Create',
  delete: 'Delete',
};

export const OP_OUTCOME_LABEL = {
  updated: 'Updated',
  restarted: 'Restarted',
  restored: 'Restored',
  changed: 'Changed',
  created: 'Created',
  deleted: 'Deleted',
  untouched: 'Untouched',
  'rolled-back': 'Rolled back',
  reverted: 'Reverted',
  removed: 'Removed',
  failed: 'Failed',
  'needs-attention': 'Needs attention',
  refused: 'Refused',
  skipped: 'Skipped',
};

const DOCKER_STEPS = {
  checking: 'Check', pulling: 'Get the version', stopping: 'Stop', saving: 'Save the data', saved: 'Check the save', writing: 'Change the version',
  restoring: 'Put the data back', starting: 'Start', testing: 'Check that it works', tidying: 'Clean up', undoing: 'Undo', 'undo-restoring': 'Put the data back',
};

export const OP_STEP_LABEL = {
  'docker-update': DOCKER_STEPS,
  'docker-rollback': DOCKER_STEPS,
  'system-update': {
    install: 'Install updates',
  },
  'system-restart': {
    restart: 'Restart system',
  },
  delete: {
    check: 'Check container & backup storage',
    backup: 'Protected backup of all disks',
    destroy: 'Delete container & disks',
    cleanup: 'Remove from console',
  },
};

export function fmtOpKind(kind) {
  return OP_KIND_LABEL[kind] || orDash(kind);
}

export function fmtOpOutcome(outcome) {
  return OP_OUTCOME_LABEL[outcome] || orDash(outcome);
}

export function fmtOpStep(kind, step) {
  return OP_STEP_LABEL[kind]?.[step] || orDash(step);
}

const RECOVERY_CMD_RE = /^(?:pct|oci-console)\s+\S/;

export function extractRecoveryCommands(events) {
  if (!Array.isArray(events)) return '';
  const pattern = /run on (?:this )?host as root:\s*(.*)$/i;
  const idx = events.findIndex((e) => pattern.test(e.text || ''));
  if (idx === -1) return '';
  const match = pattern.exec(events[idx].text || '');
  const inline = (match?.[1] || '').trim();
  if (inline) return RECOVERY_CMD_RE.test(inline) ? inline : '';

  const lines = [];
  for (let i = idx + 1; i < events.length; i++) {
    const ev = events[i];
    if (ev.kind === 'end' || ev.kind === 'step') break;
    if (ev.kind !== 'line') continue;
    const line = (ev.text || '').trim();
    if (!line || !RECOVERY_CMD_RE.test(line)) break;
    lines.push(line);
  }
  return lines.join('\n');
}

export const COPY_FRESH_MS = 8000;

export function decideRecoveryCopy({ op, lastVerifiedAt, now, hasCommands, maxAgeMs = COPY_FRESH_MS }) {
  if (!op || op.outcome !== 'needs-attention' || op.resolved) return 'resolved';
  if (!hasCommands) return 'no-commands';
  if (!isNum(lastVerifiedAt) || !isNum(now) || now < lastVerifiedAt || (now - lastVerifiedAt) >= maxAgeMs) {
    return 'verify';
  }
  return 'copy';
}

export function shouldShowQueue(queue, opId) {
  if (!Array.isArray(queue) || !queue.length) return false;
  return queue.some((q) => q && (q.id === opId || q.state === 'waiting' || q.state === 'running'));
}

export function isImageVar(vars, key) {
  return Array.isArray(vars?.image) && vars.image.includes(key);
}

export function buildVariableChanges(vars, draftEnv, removedKeys) {
  const imageSet = new Set(Array.isArray(vars?.image) ? vars.image : []);
  const remove = (Array.isArray(removedKeys) ? removedKeys : []).filter((k) => !imageSet.has(k));
  const removedSet = new Set(remove);
  const set = {};
  for (const [k, v] of Object.entries(draftEnv || {})) {
    if (!removedSet.has(k) && vars?.env?.[k] !== v) set[k] = v;
  }
  return { set, remove };
}

export const PVE_LIVE_FIELDS = ['status', 'uptime', 'memory', 'cpu', 'net', 'cores', 'ip', 'spark'];
export const HOST_LIVE_FIELDS = [
  'uid', 'operation', 'tag', 'digest', 'image', 'update', 'checkedAt', 'checkError',
  'lastBackup', 'disks', 'listed', 'allowed', 'name', 'url',
];

function parseIsoMs(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function isSourceOlder(nextAsOf, prevAsOf) {
  const prevMs = parseIsoMs(prevAsOf);
  if (prevMs === null) return false;
  const nextMs = parseIsoMs(nextAsOf);
  if (nextMs === null) return true;
  return nextMs < prevMs;
}

function canUseOverviewSource(overviewAsOf, baselineAsOf) {
  const baseMs = parseIsoMs(baselineAsOf);
  if (baseMs === null) return true;
  const ovMs = parseIsoMs(overviewAsOf);
  if (ovMs === null) return false;
  return ovMs > baseMs;
}

export function dockerImageLabel({ image, tag }) {
  if (!image) return 'Image without a name';
  return `${image.replace(/^docker\.io\/(library\/)?/, '')}${tag ? `:${tag}` : ''}`;
}

// The detail of a container, with what the live list says of it only if the list is later.
export function liveDocker(detail, row, asOf) {
  if (!row || !isSourceOlder(detail.asOf, asOf)) return detail;
  return { ...detail, status: row.status, health: row.health, memory: row.memory, cpu: row.cpu, update: row.update, operation: row.operation };
}

// The same tag may have been built again.
export const newVersion = ({ tag, update }) => (update.tag === tag ? `New build of ${tag}` : `${update.tag} available`);

export function dockerTone({ status, health }) {
  if (status === 'stopped') return 'off';
  if (health === 'unhealthy') return 'bad';
  return status === 'running' && health !== 'starting' ? 'good' : 'warn';
}

function mergeDockerSource(prevSrc, nextSrc, usePrevStatus) {
  if (!prevSrc && !nextSrc) return undefined;
  if (!prevSrc) return nextSrc;
  if (!nextSrc) return prevSrc;
  // A newer overview reporting `asOf: null` is a hard reset boundary in either delivery order.
  if (!usePrevStatus && nextSrc.asOf === null) return nextSrc;
  if (usePrevStatus && prevSrc.asOf === null) return prevSrc;

  const listOlder = isSourceOlder(nextSrc.asOf, prevSrc.asOf);
  const listFrom = listOlder ? prevSrc : nextSrc;
  const statusFrom = usePrevStatus ? prevSrc : nextSrc;
  const sameStatus = (listFrom.error ?? null) === (statusFrom.error ?? null)
    && Boolean(listFrom.late) === Boolean(statusFrom.late);

  let machine = listFrom.machine;
  let machineAt = listFrom.machineAt;
  let machineChanged = false;
  const prevHasMachine = Boolean(prevSrc.machine || prevSrc.machineAt);
  const nextHasMachine = Boolean(nextSrc.machine || nextSrc.machineAt);
  if (prevHasMachine && nextHasMachine) {
    const prevKey = prevSrc.machineAt ?? prevSrc.asOf;
    const nextKey = nextSrc.machineAt ?? nextSrc.asOf;
    const machineFrom = isSourceOlder(nextKey, prevKey) ? prevSrc : nextSrc;
    machine = machineFrom.machine;
    machineAt = machineFrom.machineAt;
    machineChanged = machineFrom !== listFrom;
  } else if (prevHasMachine && !nextHasMachine) {
    machine = prevSrc.machine;
    machineAt = prevSrc.machineAt;
    machineChanged = listFrom !== prevSrc;
  } else if (!prevHasMachine && nextHasMachine) {
    machine = nextSrc.machine;
    machineAt = nextSrc.machineAt;
    machineChanged = listFrom !== nextSrc;
  }

  if (!listOlder && sameStatus && !machineChanged) return nextSrc;
  if (listOlder && sameStatus && !machineChanged) return prevSrc;

  const out = {
    ...listFrom,
    error: statusFrom.error ?? null,
    late: Boolean(statusFrom.late),
  };
  if (machine !== undefined) out.machine = machine;
  if (machineAt !== undefined) out.machineAt = machineAt;
  return out;
}

export function mergeOverview(prev, next) {
  if (!next) return prev;
  if (!prev) return next;
  // Status (error/late) and host membership follow overview `at`; figures follow each source's `asOf` (and `machineAt`).
  const ovOlder = isSourceOlder(next.at, prev.at);
  const systemsOut = (ovOlder ? prev.systems : next.systems) ?? (ovOlder ? next.systems : prev.systems);
  const base = mergeProxmox(prev, next, ovOlder);
  const [before, after] = [prev.sources?.docker, next.sources?.docker];
  if (!after) {
    if (!before) {
      if (systemsOut === undefined || base === prev || base.systems === systemsOut) return base;
      return { ...base, systems: systemsOut };
    }
    return {
      ...base,
      ...(ovOlder && prev.at !== undefined ? { at: prev.at } : next.at !== undefined ? { at: next.at } : {}),
      docker: prev.docker || [],
      ...(systemsOut !== undefined ? { systems: systemsOut } : {}),
      sources: { ...base.sources, docker: before },
    };
  }
  const hosts = Object.keys(ovOlder && before ? before : after);
  const mergedDockerSources = {};
  const mergedDockerApps = [];
  let dockerChanged = base !== next || ovOlder || systemsOut !== next.systems;
  for (const host of hosts) {
    const prevSrc = before?.[host];
    const nextSrc = after?.[host];
    const mergedSrc = mergeDockerSource(prevSrc, nextSrc, ovOlder);
    if (mergedSrc) {
      mergedDockerSources[host] = mergedSrc;
      if (mergedSrc !== nextSrc) dockerChanged = true;
    }
    const prevIsNewerReset = ovOlder && prevSrc?.asOf === null;
    const nextIsNewerReset = !ovOlder && nextSrc?.asOf === null;
    const usePrevApps = prevIsNewerReset || (!nextIsNewerReset && (!nextSrc || (prevSrc && isSourceOlder(nextSrc.asOf, prevSrc.asOf))));
    if (usePrevApps) dockerChanged = true;
    const appsFrom = usePrevApps ? prev : next;
    mergedDockerApps.push(...(appsFrom.docker || []).filter((a) => a.host === host));
  }
  if (!dockerChanged) return next;
  const out = {
    ...base,
    docker: mergedDockerApps,
    ...(systemsOut !== undefined ? { systems: systemsOut } : {}),
    sources: { ...base.sources, docker: mergedDockerSources },
  };
  const chosenAt = ovOlder ? prev.at : next.at;
  if (chosenAt !== undefined) out.at = chosenAt;
  return out;
}

function mergeProxmoxServer(prevSrv, nextSrv, prevPair, nextPair, prevApps, nextApps, ovOlder) {
  const prevPveSrc = prevPair?.proxmox;
  const nextPveSrc = nextPair?.proxmox;
  const prevHostSrc = prevPair?.host;
  const nextHostSrc = nextPair?.host;

  const pveOlder = Boolean(prevPveSrc && nextPveSrc && isSourceOlder(nextPveSrc.asOf, prevPveSrc.asOf));
  const hostOlder = Boolean(prevHostSrc && nextHostSrc && isSourceOlder(nextHostSrc.asOf, prevHostSrc.asOf));
  const pveEqual = Boolean(prevPveSrc && nextPveSrc && !pveOlder && !isSourceOlder(prevPveSrc.asOf, nextPveSrc.asOf));
  const hostEqual = Boolean(prevHostSrc && nextHostSrc && !hostOlder && !isSourceOlder(prevHostSrc.asOf, nextHostSrc.asOf));

  const usePrevPveFigs = pveOlder || (pveEqual && ovOlder);
  const usePrevHostFigs = hostOlder || (hostEqual && ovOlder);

  const pveStatusFrom = (ovOlder ? prevPveSrc : nextPveSrc) ?? null;
  const hostStatusFrom = (ovOlder ? prevHostSrc : nextHostSrc) ?? null;

  const sameStatus = (a, b) => (a?.error ?? null) === (b?.error ?? null) && Boolean(a?.late) === Boolean(b?.late);
  const pveFiguresFrom = usePrevPveFigs ? prevSrv : nextSrv;
  const pveSrcFigs = usePrevPveFigs ? prevPveSrc : nextPveSrc;
  const hostSrcFigs = usePrevHostFigs ? prevHostSrc : nextHostSrc;

  const baseApps = usePrevPveFigs ? prevApps : nextApps;
  const otherApps = usePrevPveFigs ? nextApps : prevApps;
  const otherByVmid = new Map(otherApps.map((a) => [Number(a.vmid), a]));
  const apps = baseApps.map((baseApp) => {
    if (usePrevHostFigs === usePrevPveFigs) return baseApp;
    const otherApp = otherByVmid.get(Number(baseApp.vmid));
    if (!otherApp) return baseApp;
    const out = { ...baseApp };
    for (const k of HOST_LIVE_FIELDS) if (k in otherApp) out[k] = otherApp[k];
    return out;
  });

  const changed = usePrevPveFigs
    || usePrevHostFigs
    || !sameStatus(pveStatusFrom, nextPveSrc)
    || !sameStatus(hostStatusFrom, nextHostSrc);
  const sameAsPrev = usePrevPveFigs
    && usePrevHostFigs
    && (ovOlder || (sameStatus(pveStatusFrom, prevPveSrc) && sameStatus(hostStatusFrom, prevHostSrc)));

  const proxmoxOut = prevPveSrc || nextPveSrc
    ? {
        ...(pveSrcFigs || {}),
        ...(pveStatusFrom ? { error: pveStatusFrom.error ?? null, late: Boolean(pveStatusFrom.late) } : {}),
      }
    : undefined;
  const hostOut = prevHostSrc || nextHostSrc
    ? {
        ...(hostSrcFigs || {}),
        ...(hostStatusFrom ? { error: hostStatusFrom.error ?? null, late: Boolean(hostStatusFrom.late) } : {}),
      }
    : undefined;

  return {
    server: pveFiguresFrom || nextSrv || prevSrv,
    apps,
    pair: {
      ...(proxmoxOut ? { proxmox: proxmoxOut } : {}),
      ...(hostOut ? { host: hostOut } : {}),
    },
    changed,
    sameAsPrev,
  };
}

function mergeProxmox(prev, next, ovOlder = isSourceOlder(next.at, prev.at)) {
  const statusQueueFrom = ovOlder ? prev : next;
  const queueOut = statusQueueFrom.queue ?? (ovOlder ? next.queue : prev.queue);
  const membershipFrom = ovOlder ? prev : next;
  const serversList = membershipFrom.servers ?? [];
  const prevServers = new Map((prev.servers ?? []).map((s) => [s.id, s]));
  const nextServers = new Map((next.servers ?? []).map((s) => [s.id, s]));

  let changed = ovOlder || queueOut !== next.queue || (membershipFrom.servers !== next.servers && (membershipFrom.servers?.length || next.servers?.length));
  const sameMembership = (prev.servers?.length || 0) === (next.servers?.length || 0)
    && serversList.every((s) => prevServers.has(s.id) && nextServers.has(s.id));
  const hasBothAt = prev.at !== undefined && next.at !== undefined;
  let allSameAsPrev = sameMembership && (ovOlder || !hasBothAt || queueOut === prev.queue);
  const mergedServers = [];
  const mergedApps = [];
  const mergedPveSources = {};

  for (const s of serversList) {
    const id = s.id;
    const prevSrv = prevServers.get(id);
    const nextSrv = nextServers.get(id);
    const prevPair = prev.sources?.proxmox?.[id];
    const nextPair = next.sources?.proxmox?.[id];
    const prevApps = (prev.apps || []).filter((a) => a.server === id);
    const nextApps = (next.apps || []).filter((a) => a.server === id);
    const res = mergeProxmoxServer(prevSrv, nextSrv, prevPair, nextPair, prevApps, nextApps, ovOlder);
    if (res.changed) changed = true;
    if (!res.sameAsPrev) allSameAsPrev = false;
    mergedServers.push(res.server);
    mergedApps.push(...res.apps);
    if (Object.keys(res.pair).length) mergedPveSources[id] = res.pair;
  }

  if (!changed) return next;
  if (allSameAsPrev && serversList.length > 0) return prev;

  const out = {
    servers: mergedServers,
    apps: mergedApps,
    sources: {
      proxmox: mergedPveSources,
    },
    queue: queueOut,
  };
  const chosenAt = ovOlder ? prev.at : next.at;
  if (chosenAt !== undefined) out.at = chosenAt;
  return out;
}

export function mergeAppWithOverview(detailApp, detailMeta, overview) {
  if (!detailApp) return null;
  const ovApp = overview?.apps?.find(
    (a) => a.server === detailApp.server && Number(a.vmid) === Number(detailApp.vmid),
  );
  if (!ovApp) return detailApp;

  const pair = overview?.sources?.proxmox?.[detailApp.server];
  const usePve = canUseOverviewSource(pair?.proxmox?.asOf, detailMeta?.proxmoxAsOf);
  const useHost = canUseOverviewSource(pair?.host?.asOf, detailMeta?.hostAsOf);
  if (!usePve && !useHost) return detailApp;

  const merged = { ...detailApp };
  if (usePve) {
    for (const k of PVE_LIVE_FIELDS) if (k in ovApp) merged[k] = ovApp[k];
  }
  if (useHost) {
    for (const k of HOST_LIVE_FIELDS) if (k in ovApp) merged[k] = ovApp[k];
  }
  return merged;
}
