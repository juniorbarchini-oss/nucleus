// Helpers for Debian systems (Docker hosts and full-Debian Proxmox containers).

export const SYSTEM_ID_RE = /^(?:docker\.[a-z0-9-]+|lxc\.[a-z0-9-]+\.\d+)$/;

export function systemPath(id) {
  return `/systems/${encodeURIComponent(id)}`;
}

export function isSystemDockerHost(sys) {
  return Boolean(sys?.host);
}

export function isSystemContainer(sys) {
  return Boolean(sys && !sys.host && sys.server && sys.vmid !== null && sys.vmid !== undefined);
}

export function systemDockerHost(sysOrId) {
  if (typeof sysOrId === 'string') {
    return sysOrId.startsWith('docker.') ? sysOrId.slice(7) || null : null;
  }
  return sysOrId?.host || null;
}

export function findSystemForDockerHost(systems, host) {
  if (!Array.isArray(systems) || !host) return null;
  return systems.find((s) => s && s.host === host) || null;
}

export function systemsForProxmox(systems, serverId) {
  if (!Array.isArray(systems) || !serverId) return [];
  return systems
    .filter((s) => s && !s.host && s.server === serverId)
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
}

export function opBelongsToServer(op, entry) {
  if (!op || !entry) return false;
  if (op.system) {
    if (entry.kind === 'oci') return Boolean(entry.serverId && op.system.startsWith(`lxc.${entry.serverId}.`));
    return op.system === `docker.${entry.name}`;
  }
  if (entry.kind === 'oci') return !op.app && op.server === entry.serverId;
  return op.app?.host === entry.name;
}

export function systemKept(sys) {
  return Array.isArray(sys?.kept) ? sys.kept.filter(Boolean) : [];
}

export function systemStatus(sys) {
  const op = Boolean(sys?.operation && !sys.operation.outcome);
  const running = Boolean(sys?.running);
  const checked = Boolean(sys?.checkedAt);
  const waiting = Number(sys?.waiting || 0);
  const security = Number(sys?.security || 0);
  const kept = systemKept(sys);
  const hasRestart = Boolean(sys?.restart);
  const broken = Boolean(sys?.broken);
  const error = sys?.error || null;

  const canUpdate = Boolean(running && !op && (waiting > 0 || broken));
  const canRestart = Boolean(running && !op && hasRestart);
  const canCheck = Boolean(running && !op);

  let key = 'current';
  let label = 'Up to date';
  let tone = 'good';

  if (op) {
    key = 'running-op';
    label = sys.operation.kind === 'system-restart' ? 'Restarting…' : 'Updating…';
    tone = 'info';
  } else if (!running) {
    key = 'stopped';
    label = 'Stopped';
    tone = 'off';
  } else if (broken) {
    key = 'broken';
    label = 'Unfinished update';
    tone = 'bad';
  } else if (error) {
    key = 'error';
    label = 'Check failed';
    tone = checked ? 'warn' : 'bad';
  } else if (!checked) {
    key = 'unchecked';
    label = 'Not checked yet';
    tone = '';
  } else if (hasRestart) {
    key = 'restart';
    label = 'Restart pending';
    tone = 'warn';
  } else if (security > 0) {
    key = 'security';
    label = `${security} security`;
    tone = 'bad';
  } else if (waiting > 0) {
    key = 'updates';
    label = `${waiting} update${waiting === 1 ? '' : 's'}`;
    tone = '';
  } else if (kept.length > 0) {
    key = 'kept';
    label = `${kept.length} not installed`;
    tone = '';
  }

  return {
    key,
    label,
    tone,
    running,
    checked,
    waiting,
    security,
    kept,
    hasRestart,
    broken,
    error,
    op,
    canUpdate,
    canRestart,
    canCheck,
  };
}

// Structured summary of counts so UI components keep security red and normal updates calm.
export function systemCountParts(sys) {
  const waiting = Number(sys?.waiting || 0);
  const security = Number(sys?.security || 0);
  const kept = systemKept(sys);
  const checked = Boolean(sys?.checkedAt);
  if (!checked && waiting === 0) {
    return {
      waiting: 0,
      security: 0,
      checked: false,
      hasSecurity: false,
      mainText: sys?.error ? 'Check failed' : 'Not checked yet',
      securityText: null,
    };
  }
  if (waiting > 0) {
    return {
      waiting,
      security,
      checked,
      hasSecurity: security > 0,
      mainText: `${waiting} update${waiting === 1 ? '' : 's'}`,
      securityText: security > 0 ? `${security} security` : null,
    };
  }
  return {
    waiting: 0,
    security: 0,
    checked,
    hasSecurity: false,
    mainText: sys?.broken
      ? 'Unfinished update'
      : kept.length > 0
        ? `${kept.length} not installed`
        : 'Up to date',
    securityText: null,
  };
}

export function systemPlaceLabel(sys, serverName = null) {
  if (!sys) return '';
  if (sys.host) return 'Docker host';
  const where = serverName || sys.server || '';
  return where && sys.vmid != null ? `${where} · CT ${sys.vmid}` : where || 'Container';
}

export function systemRestartDetails(restart) {
  if (!restart) return [];
  const items = [];
  if (restart.kernel) items.push(`New kernel waiting: ${restart.kernel}`);
  if (Array.isArray(restart.programs) && restart.programs.length) {
    items.push(`Programs still running with replaced files: ${restart.programs.join(', ')}`);
  }
  if (restart.asked) items.push('Debian asks for a restart.');
  return items;
}

export function systemRestartWarning(sys, version = null) {
  if (!sys) return [];
  if (sys.host) {
    const hasSelf = version?.self?.host === sys.host;
    return [
      `All Docker containers on ${sys.name} will stop while the host restarts.`,
      hasSelf
        ? 'Nucleus runs on this host and will go offline for a moment, then come back automatically.'
        : 'If Nucleus runs on this host, it will go offline for a moment and come back automatically.',
    ];
  }
  return [`${sys.name} will stop for a moment while it restarts.`];
}

export function systemRunsSelf(sys, version = null) {
  return Boolean(sys?.host && version?.self?.host === sys.host);
}

export function systemsPendingCount(systems) {
  if (!Array.isArray(systems)) return 0;
  return systems.filter((s) => s && (Number(s.waiting || 0) > 0 || s.broken)).length;
}

export function hasPendingSystemItems(systems) {
  if (!Array.isArray(systems)) return false;
  return systems.some(
    (s) => s && (Number(s.waiting || 0) > 0 || systemKept(s).length > 0 || s.broken || s.restart || s.error || !s.checkedAt),
  );
}

// Restart notice and button follow the live system state in overview; old op text stays as history.
export function systemNeedsRestartAfterOp(op, sys) {
  if (!op || op.kind !== 'system-update' || op.outcome !== 'updated') return null;
  if (sys) return Boolean(sys.restart);
  return null;
}

export function systemOpFromId(systemId, serverName = null) {
  if (!systemId) return '';
  if (systemId.startsWith('docker.')) {
    return `${systemId.slice(7)} · Debian host`;
  }
  const m = systemId.match(/^lxc\.([^.]+)\.(\d+)$/);
  if (m) {
    const srv = serverName || m[1];
    return `${srv} · CT ${m[2]} (Debian)`;
  }
  return systemId;
}

export function systemAttentionItems(systems) {
  if (!Array.isArray(systems)) return [];
  const items = [];
  for (const s of systems) {
    if (!s) continue;
    const to = systemPath(s.id);
    if (s.broken) {
      items.push({ severity: 'bad', title: `${s.name} unfinished update`, detail: 'Debian', to });
    } else if (Number(s.security || 0) > 0) {
      items.push({ severity: 'bad', title: `${s.name} ${s.security} security`, detail: 'Debian', to });
    }
    if (s.restart) {
      items.push({ severity: 'warn', title: `${s.name} restart pending`, detail: 'Debian', to });
    }
    if (s.error && !s.checkedAt) {
      items.push({ severity: 'warn', title: `${s.name} check failed`, detail: 'Debian', to });
    }
  }
  return items;
}
