// Pure storage calculation helpers matching docs/api.md (GET /api/storage).
// Rules enforced everywhere:
// - `bytes: null` is unknown and stays null (rendered as "—"), never coerced to 0.
// - `disk: null` with `network: true` is off-server; without `network: true` is unknown disk.
// - `layers` and `unused` are shared Docker internals, never attributed to an app.
// - Shared images and shared data folders (`users.length > 1`) are counted ONCE in every total.
// - Docker owners always use tagged keys: `stack/<project>` vs `container/<name>`.
import { DASH, fmtBytes, isNum } from './format.js';
import { dockerOwnerKey, ociAppPath, proxmoxIdFromStorageId, serverBasePath } from './servers.js';

export const SHARED_LAYERS_LABEL = 'Shared layers';
export const UNUSED_IMAGES_LABEL = 'Unused images';

export function knownBytes(value) {
  return isNum(value) && value >= 0 ? value : null;
}

export function isNetworkPart(part) {
  return part?.disk === null && Boolean(part?.network);
}

export function isUnknownDiskPart(part) {
  return part?.disk === null && !part?.network;
}

export function isLocalPart(part) {
  return Boolean(part) && part.disk !== null;
}

export function fmtMeasuredBytes(bytes, hasUnknown = false) {
  if (!isNum(bytes) || bytes < 0) return DASH;
  return hasUnknown ? `at least ${fmtBytes(bytes)}` : fmtBytes(bytes);
}

// Sum finite non-negative byte counts. Returns null when list is non-empty and every entry is null.
export function sumPartBytes(parts) {
  if (!Array.isArray(parts) || parts.length === 0) return 0;
  let total = 0;
  let anyKnown = false;
  for (const p of parts) {
    const b = knownBytes(p?.bytes);
    if (b !== null) {
      total += b;
      anyKnown = true;
    }
  }
  return anyKnown ? total : null;
}

// Like sumPartBytes, but returns null if no matching parts exist (e.g. newly created container not measured yet).
export function sumMeasuredBytes(parts) {
  if (!Array.isArray(parts) || parts.length === 0) return null;
  return sumPartBytes(parts);
}

export function joinList(items) {
  const list = items.filter(Boolean);
  if (list.length <= 1) return list[0] || '';
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;
}

export function diskLabel(disks, diskId) {
  if (diskId === null || diskId === undefined) return null;
  const found = (disks || []).find((d) => d.id === diskId);
  if (!found) return String(diskId);
  return found.names?.length ? found.names.join(', ') : String(found.id);
}

export function partTitle(part) {
  if (!part) return '';
  if (part.kind === 'layers') return SHARED_LAYERS_LABEL;
  if (part.kind === 'unused') return UNUSED_IMAGES_LABEL;
  if (part.kind === 'system') return 'System';
  if (part.kind === 'layer') return 'Writable layer';
  if (part.kind === 'image') return part.source ? part.source.replace(/^docker\.io\/(library\/)?/, '') : 'Image';
  if (part.kind === 'data') return part.path || part.source || 'Data';
  return part.kind || 'Part';
}

export function serverStorageTotals(storageServer) {
  if (!storageServer) {
    return {
      total: null,
      used: null,
      apps: null,
      other: null,
      free: null,
      unplaced: 0,
      disks: [],
      networkParts: [],
      unknownDiskParts: [],
      unknownParts: [],
      at: null,
      measuring: false,
      error: null,
      isFirstMeasure: false,
    };
  }
  const parts = storageServer.parts || [];
  const networkParts = parts.filter(isNetworkPart);
  const unknownDiskParts = parts.filter(isUnknownDiskPart);
  const unknownParts = parts.filter((p) => !isNetworkPart(p) && knownBytes(p.bytes) === null && !p.same);
  return {
    total: knownBytes(storageServer.total),
    used: knownBytes(storageServer.used),
    apps: knownBytes(storageServer.apps),
    other: knownBytes(storageServer.other),
    free: knownBytes(storageServer.free),
    unplaced: knownBytes(storageServer.unplaced) ?? 0,
    disks: storageServer.disks || [],
    networkParts,
    unknownDiskParts,
    unknownParts,
    at: storageServer.at ?? null,
    measuring: Boolean(storageServer.measuring),
    error: storageServer.error ?? null,
    isFirstMeasure: storageServer.at === null,
  };
}

// Group a Docker host's containers by Compose project using tagged keys.
// Standalone containers (project === null) stay individual items.
export function groupDockerStacks(containers = []) {
  const map = new Map();
  const standalone = [];
  for (const c of containers) {
    if (!c.project) {
      standalone.push({
        key: `container/${c.name}`,
        isStack: false,
        name: c.name,
        project: null,
        containers: [c],
      });
      continue;
    }
    const key = `stack/${c.project}`;
    if (!map.has(key)) {
      map.set(key, {
        key,
        isStack: true,
        name: c.project,
        project: c.project,
        containers: [],
      });
    }
    map.get(key).containers.push(c);
  }
  return [...map.values(), ...standalone].sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
}

function ownerInfoForUser(userName, dockerContainers, hostName) {
  const found = (dockerContainers || []).find((c) => c.name === userName);
  const project = found?.project || null;
  const key = dockerOwnerKey(project, userName);
  const label = project || userName;
  const to = found
    ? (project
      ? `${serverBasePath('docker', hostName)}/stacks/${encodeURIComponent(project)}`
      : `/docker/${encodeURIComponent(hostName)}/${encodeURIComponent(userName)}`)
    : null;
  return { key, label, to, known: Boolean(found) };
}

// Build zoomed-in segments representing ONLY app space on local disks.
// Every local part with known bytes is placed in exactly one segment (zero double-counting).
// Uses tagged keys (`stack/<project>` vs `container/<name>`) so homonyms never collide.
export function zoomedAppSegments(storageServer, { ociApps = [], dockerContainers = [] } = {}) {
  if (!storageServer) return [];
  const parts = (storageServer.parts || []).filter((p) => isLocalPart(p) && knownBytes(p.bytes) > 0);
  const buckets = new Map();
  const add = (key, label, bytes, meta = {}) => {
    const prev = buckets.get(key);
    if (prev) prev.bytes += bytes;
    else buckets.set(key, { key, label, bytes, ...meta });
  };

  if (storageServer.kind === 'proxmox') {
    const serverId = proxmoxIdFromStorageId(storageServer.id);
    const scoped = serverId ? ociApps.filter((a) => a.server === serverId) : ociApps;
    const nameByVmid = new Map(scoped.map((a) => [Number(a.vmid), a.name]));
    for (const p of parts) {
      const vmid = p.vmid;
      const label = nameByVmid.get(Number(vmid)) || `CT ${vmid}`;
      add(`oci/${vmid}`, label, p.bytes, { to: serverId ? ociAppPath(serverId, vmid) : `/apps/${vmid}`, kind: 'oci' });
    }
  } else {
    for (const p of parts) {
      if (p.kind === 'layers') {
        add('internal/layers', SHARED_LAYERS_LABEL, p.bytes, { kind: 'internal' });
        continue;
      }
      if (p.kind === 'unused') {
        add('internal/unused', UNUSED_IMAGES_LABEL, p.bytes, { kind: 'internal' });
        continue;
      }
      const users = p.users || [];
      if (!users.length) {
        add('internal/other', 'Shared Docker data', p.bytes, { kind: 'internal' });
        continue;
      }
      const owners = new Map();
      for (const u of users) {
        const info = ownerInfoForUser(u, dockerContainers, storageServer.name);
        if (!owners.has(info.key)) owners.set(info.key, info);
      }
      if (owners.size === 1) {
        const [only] = owners.values();
        add(only.key, only.label, p.bytes, { to: only.to, kind: 'app' });
      } else {
        add('internal/cross-shared', 'Shared across stacks', p.bytes, { kind: 'internal' });
      }
    }
  }

  return [...buckets.values()].sort((a, b) => b.bytes - a.bytes);
}

// List apps/stacks/internals that live on a single physical disk.
// Each part on the disk is counted once, using tagged owner keys.
export function appsOnDisk(storageServer, diskId, { ociApps = [], dockerContainers = [] } = {}) {
  if (!storageServer) return { apps: [], internals: [] };
  const parts = (storageServer.parts || []).filter((p) => p.disk === diskId);
  const appMap = new Map();
  const internals = [];
  const addApp = (key, label, bytes, to, known = true) => {
    const prev = appMap.get(key);
    if (prev) {
      if (bytes !== null) prev.bytes = (prev.bytes ?? 0) + bytes;
      prev.hasUnknown = prev.hasUnknown || bytes === null;
      prev.known = prev.known && known;
    } else {
      appMap.set(key, { key, label, bytes, hasUnknown: bytes === null, to, known });
    }
  };

  if (storageServer.kind === 'proxmox') {
    const serverId = proxmoxIdFromStorageId(storageServer.id);
    const scoped = serverId ? ociApps.filter((a) => a.server === serverId) : ociApps;
    const nameByVmid = new Map(scoped.map((a) => [Number(a.vmid), a.name]));
    for (const p of parts) {
      if (p.same !== undefined && p.same !== null) continue;
      const b = knownBytes(p.bytes);
      const label = nameByVmid.get(Number(p.vmid)) || `CT ${p.vmid}`;
      addApp(`oci/${p.vmid}`, label, b, serverId ? ociAppPath(serverId, p.vmid) : `/apps/${p.vmid}`);
    }
  } else {
    for (const p of parts) {
      const b = knownBytes(p.bytes);
      if (p.kind === 'layers') {
        internals.push({ key: 'layers', label: SHARED_LAYERS_LABEL, bytes: b, kind: 'layers' });
        continue;
      }
      if (p.kind === 'unused') {
        internals.push({ key: 'unused', label: UNUSED_IMAGES_LABEL, bytes: b, kind: 'unused' });
        continue;
      }
      const users = p.users || [];
      const owners = new Map();
      for (const u of users) {
        const info = ownerInfoForUser(u, dockerContainers, storageServer.name);
        if (!owners.has(info.key)) owners.set(info.key, info);
      }
      if (owners.size === 1) {
        const [only] = owners.values();
        addApp(only.key, only.label, b, only.to, only.known);
      } else if (owners.size > 1) {
        addApp('cross-shared', 'Shared across stacks', b, null, true);
      }
    }
  }

  const apps = [...appMap.values()]
    .filter((a) => !(a.key === 'cross-shared' && a.bytes === 0))
    .sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1) || a.label.localeCompare(b.label));
  return { apps, internals };
}

// Compute unique total size for a Proxmox OCI container from storage measurement.
export function ociStorageBreakdown(storageServer, vmid) {
  if (!storageServer || storageServer.kind !== 'proxmox') {
    return {
      measured: false,
      systemParts: [],
      dataParts: [],
      sharedParts: [],
      networkParts: [],
      unknownDiskParts: [],
      systemBytes: null,
      dataBytes: null,
      totalBytes: null,
      hasUnknown: false,
      systemDisks: [],
      dataDisks: [],
      sameDisk: null,
      verdict: null,
    };
  }
  const id = Number(vmid);
  const mine = (storageServer.parts || []).filter((p) => Number(p.vmid) === id);
  if (!mine.length) {
    return {
      measured: false,
      systemParts: [],
      dataParts: [],
      sharedParts: [],
      networkParts: [],
      unknownDiskParts: [],
      systemBytes: null,
      dataBytes: null,
      totalBytes: null,
      hasUnknown: false,
      systemDisks: [],
      dataDisks: [],
      sameDisk: null,
      verdict: null,
    };
  }
  const networkParts = mine.filter(isNetworkPart);
  const unknownDiskParts = mine.filter(isUnknownDiskPart);
  const local = mine.filter(isLocalPart);
  const sharedParts = local.filter((p) => p.same !== undefined && p.same !== null);
  const systemParts = local.filter((p) => p.kind === 'system');
  const dataParts = local.filter((p) => p.kind === 'data');
  const ownLocal = local.filter((p) => p.same === undefined || p.same === null);
  const systemDisks = [...new Set(systemParts.map((p) => p.disk))];
  const dataDisks = [...new Set(dataParts.map((p) => p.disk))];
  const sysLabels = systemDisks.map((d) => diskLabel(storageServer.disks, d));
  const dataLabels = dataDisks.map((d) => diskLabel(storageServer.disks, d));
  const systemBytes = sumMeasuredBytes(systemParts.filter((p) => p.same === undefined || p.same === null));
  const dataOwnParts = dataParts.filter((p) => p.same === undefined || p.same === null);
  const dataBytes = dataOwnParts.length ? sumMeasuredBytes(dataOwnParts) : (dataParts.length ? null : 0);
  const totalBytes = sumMeasuredBytes(ownLocal);
  const hasUnknown = ownLocal.some((p) => knownBytes(p.bytes) === null) || unknownDiskParts.length > 0;

  // Never emit a disk placement verdict when any non-network part has an unknown disk.
  let sameDisk = null;
  let verdict = null;
  if (unknownDiskParts.length === 0) {
    if (systemDisks.length && dataDisks.length) {
      const allSame = dataDisks.every((d) => systemDisks.includes(d)) && systemDisks.length === dataDisks.length;
      sameDisk = allSame;
      verdict = allSame
        ? `System and data are on the same disk (${joinList(sysLabels)}).`
        : `Data lives on a separate disk (${joinList(dataLabels)}). System is on ${joinList(sysLabels)}.`;
    } else if (systemDisks.length) {
      sameDisk = true;
      verdict = `System is on ${joinList(sysLabels)} (no separate data disk).`;
    }
  }

  return {
    measured: true,
    systemParts,
    dataParts,
    sharedParts,
    networkParts,
    unknownDiskParts,
    systemBytes,
    dataBytes,
    totalBytes,
    hasUnknown,
    systemDisks,
    dataDisks,
    sysLabels,
    dataLabels,
    sameDisk,
    verdict,
  };
}

// Compute unique total size for a Docker Compose stack.
// Shared images and shared folders (`users.length > 1`) are counted EXACTLY ONCE.
// `disk: null` network folders and `bytes: null` parts are never included in local sums.
export function stackStorageBreakdown(storageServer, projectName, hostContainers = []) {
  const members = hostContainers.filter((c) => c.project === projectName);
  const memberNames = new Set(members.map((c) => c.name));
  const disks = storageServer?.disks || [];

  const empty = {
    members,
    measured: false,
    totalBytes: null,
    hasUnknown: false,
    parts: [],
    sharedFolders: [],
    sharedImages: [],
    networkParts: [],
    unknownDiskParts: [],
    ownByContainer: new Map(members.map((c) => [c.name, { parts: [], bytes: null, hasUnknown: false }])),
    topSegments: [],
    zoomTitle: 'Containers only',
    zoomSegments: [],
    zoomTotal: null,
    diskBoxes: disks.map((d) => ({ disk: d, label: diskLabel(disks, d.id), items: [] })),
    splitAcrossDisks: false,
    verdict: null,
  };

  if (!storageServer || !memberNames.size) return empty;

  const stackParts = (storageServer.parts || []).filter(
    (p) => p.kind !== 'layers' && p.kind !== 'unused' && Array.isArray(p.users) && p.users.some((u) => memberNames.has(u)),
  );
  if (!stackParts.length) return empty;

  const networkParts = stackParts.filter(isNetworkPart);
  const unknownDiskParts = stackParts.filter(isUnknownDiskPart);
  const localParts = stackParts.filter(isLocalPart);
  const sharedFolders = localParts.filter((p) => p.kind === 'data' && p.users.length > 1);
  const sharedImages = localParts.filter((p) => p.kind === 'image' && p.users.length > 1);
  const totalBytes = sumMeasuredBytes(localParts);
  const hasUnknown = localParts.some((p) => knownBytes(p.bytes) === null) || unknownDiskParts.length > 0;

  // Per-container own parts (exclusively used by that container)
  const ownByContainer = new Map();
  for (const c of members) {
    const mine = localParts.filter((p) => p.users.length === 1 && p.users[0] === c.name);
    ownByContainer.set(c.name, {
      parts: mine,
      bytes: sumMeasuredBytes(mine),
      hasUnknown: mine.some((p) => knownBytes(p.bytes) === null),
    });
  }

  // Decide large non-shared data folders (>=60% of known total, so the zoomed bar stays readable)
  const largeThreshold = isNum(totalBytes) && totalBytes > 0 ? totalBytes * 0.6 : Infinity;
  const largeSoloData = localParts.filter(
    (p) => p.kind === 'data' && p.users.length === 1 && knownBytes(p.bytes) !== null && p.bytes >= largeThreshold,
  );
  const largeSoloSet = new Set(largeSoloData);
  const sharedSet = new Set([...sharedFolders, ...sharedImages]);

  // Top bar segments (every local part counted exactly once!)
  const topSegments = [];
  for (const sf of sharedFolders) {
    const b = knownBytes(sf.bytes);
    if (b !== null && b > 0) {
      topSegments.push({ key: `sf:${sf.source}`, label: sf.source, bytes: b, shared: true, users: sf.users, kind: 'shared-data' });
    }
  }
  for (const lf of largeSoloData) {
    topSegments.push({ key: `lf:${lf.source}`, label: lf.source, bytes: lf.bytes, shared: false, users: lf.users, kind: 'large-data' });
  }
  for (const si of sharedImages) {
    const b = knownBytes(si.bytes);
    if (b !== null && b > 0) {
      topSegments.push({ key: `si:${si.source}`, label: `${partTitle(si)} (shared)`, bytes: b, shared: true, users: si.users, kind: 'shared-image' });
    }
  }

  const remainingParts = localParts.filter((p) => !sharedSet.has(p) && !largeSoloSet.has(p));
  const containersBytes = sumPartBytes(remainingParts);
  if (isNum(containersBytes) && containersBytes > 0) {
    topSegments.push({ key: 'containers', label: 'Containers', bytes: containersBytes, shared: false, kind: 'containers' });
  }
  topSegments.sort((a, b) => b.bytes - a.bytes);

  // Zoomed bar: "Containers only" (exclusive parts excluding giant solo data folders)
  const zoomSegments = [];
  for (const c of members) {
    const mine = remainingParts.filter((p) => p.users.length === 1 && p.users[0] === c.name);
    const b = sumPartBytes(mine);
    if (isNum(b) && b > 0) {
      zoomSegments.push({
        key: `c:${c.name}`,
        label: c.name,
        bytes: b,
        to: `/docker/${encodeURIComponent(storageServer.name)}/${encodeURIComponent(c.name)}`,
      });
    }
  }
  zoomSegments.sort((a, b) => b.bytes - a.bytes);
  const zoomTotal = zoomSegments.length ? zoomSegments.reduce((s, x) => s + x.bytes, 0) : null;
  const zoomTitle = largeSoloData.length ? 'Images, DB & other container data' : 'Containers only';

  // Physical disk boxes (compact view)
  const usedDiskIds = new Set(localParts.map((p) => p.disk));
  const diskBoxes = disks.map((d) => {
    const here = [];
    for (const c of members) {
      const cParts = localParts.filter((p) => p.disk === d.id && p.users.length === 1 && p.users[0] === c.name);
      if (cParts.length) {
        here.push({
          key: `c:${c.name}`,
          title: c.name,
          sub: [...new Set(cParts.map((p) => p.kind))].join(' + '),
          bytes: sumPartBytes(cParts),
          hasUnknown: cParts.some((p) => knownBytes(p.bytes) === null),
          to: `/docker/${encodeURIComponent(storageServer.name)}/${encodeURIComponent(c.name)}`,
        });
      }
    }
    for (const sf of sharedFolders.filter((p) => p.disk === d.id)) {
      here.push({
        key: `sf:${sf.source}`,
        title: sf.source,
        sub: `shared · ${sf.users.join(', ')}`,
        bytes: knownBytes(sf.bytes),
        shared: true,
      });
    }
    for (const si of sharedImages.filter((p) => p.disk === d.id)) {
      here.push({
        key: `si:${si.source}`,
        title: partTitle(si),
        sub: `shared image · ${si.users.join(', ')}`,
        bytes: knownBytes(si.bytes),
        shared: true,
      });
    }
    return { disk: d, label: diskLabel(disks, d.id), items: here };
  });

  // Never emit a disk placement verdict when any non-network part has an unknown disk.
  let splitAcrossDisks = false;
  let verdict = null;
  if (unknownDiskParts.length === 0) {
    if (usedDiskIds.size > 1) {
      splitAcrossDisks = true;
      verdict = 'Images and data are split across separate disks.';
    } else if (usedDiskIds.size === 1) {
      const [only] = usedDiskIds;
      verdict = `Images and data are on the same disk (${diskLabel(disks, only)}).`;
    }
  }

  return {
    members,
    measured: true,
    totalBytes,
    hasUnknown,
    parts: stackParts,
    sharedFolders,
    sharedImages,
    networkParts,
    unknownDiskParts,
    ownByContainer,
    topSegments,
    zoomTitle,
    zoomSegments,
    zoomTotal,
    diskBoxes,
    splitAcrossDisks,
    verdict,
  };
}

// Compute storage summary for a single Docker container detail page.
export function dockerContainerStorageBreakdown(storageServer, containerName) {
  if (!storageServer || storageServer.kind !== 'docker') {
    return {
      measured: false,
      imageParts: [],
      layerParts: [],
      dataParts: [],
      networkParts: [],
      unknownDiskParts: [],
      imageBytes: null,
      layerBytes: null,
      dataBytes: null,
      ownTotalBytes: null,
      totalWithSharedBytes: null,
      hasUnknown: false,
      hasOwnUnknown: false,
      sameDisk: null,
      verdict: null,
      disks: [],
    };
  }
  const mine = (storageServer.parts || []).filter(
    (p) => p.kind !== 'layers' && p.kind !== 'unused' && Array.isArray(p.users) && p.users.includes(containerName),
  );
  if (!mine.length) {
    return {
      measured: false,
      imageParts: [],
      layerParts: [],
      dataParts: [],
      networkParts: [],
      unknownDiskParts: [],
      imageBytes: null,
      layerBytes: null,
      dataBytes: null,
      ownTotalBytes: null,
      totalWithSharedBytes: null,
      hasUnknown: false,
      hasOwnUnknown: false,
      sameDisk: null,
      verdict: null,
      disks: storageServer.disks || [],
    };
  }

  const annotate = (p) => ({
    ...p,
    diskLabel: diskLabel(storageServer.disks, p.disk),
    sharedWith: (p.users || []).filter((u) => u !== containerName),
  });

  const networkParts = mine.filter(isNetworkPart).map(annotate);
  const unknownDiskParts = mine.filter(isUnknownDiskPart).map(annotate);
  const local = mine.filter(isLocalPart).map(annotate);
  const imageParts = local.filter((p) => p.kind === 'image');
  const layerParts = local.filter((p) => p.kind === 'layer');
  const dataParts = local.filter((p) => p.kind === 'data');

  const imageDisks = [...new Set(imageParts.map((p) => p.disk))];
  const dataDisks = [...new Set(dataParts.map((p) => p.disk))];
  const imgLabels = imageDisks.map((d) => diskLabel(storageServer.disks, d));
  const dataLabels = dataDisks.map((d) => diskLabel(storageServer.disks, d));

  const ownOnly = local.filter((p) => p.users.length === 1);
  const imageBytes = sumMeasuredBytes(imageParts);
  const layerBytes = sumMeasuredBytes(layerParts);
  const dataBytes = dataParts.length ? sumMeasuredBytes(dataParts) : 0;
  const ownTotalBytes = sumMeasuredBytes(ownOnly);
  const totalWithSharedBytes = sumMeasuredBytes(local);
  const hasUnknown = local.some((p) => knownBytes(p.bytes) === null) || unknownDiskParts.length > 0;
  const hasOwnUnknown = ownOnly.some((p) => knownBytes(p.bytes) === null);

  // Never emit a disk placement verdict when any non-network part has an unknown disk.
  let sameDisk = null;
  let verdict = null;
  if (unknownDiskParts.length === 0) {
    if (imageDisks.length && dataDisks.length) {
      const allSame = dataDisks.every((d) => imageDisks.includes(d)) && imageDisks.length === dataDisks.length;
      sameDisk = allSame;
      if (allSame) {
        verdict = `Image and data are on the same disk (${joinList(imgLabels)}).`;
      } else if (dataDisks.length === 1 && !dataDisks.some((d) => imageDisks.includes(d))) {
        verdict = `Data lives on a separate disk (${dataLabels[0]}). The image is on ${joinList(imgLabels)}.`;
      } else {
        verdict = `Data is on ${joinList(dataLabels)}. The image is on ${joinList(imgLabels)}.`;
      }
    } else if (imageDisks.length) {
      sameDisk = true;
      verdict = `Image is on ${joinList(imgLabels)} (no local data folders).`;
    }
  }

  return {
    measured: true,
    imageParts,
    layerParts,
    dataParts,
    networkParts,
    unknownDiskParts,
    imageBytes,
    layerBytes,
    dataBytes,
    ownTotalBytes,
    totalWithSharedBytes,
    hasUnknown,
    hasOwnUnknown,
    sameDisk,
    verdict,
    disks: storageServer.disks || [],
  };
}
