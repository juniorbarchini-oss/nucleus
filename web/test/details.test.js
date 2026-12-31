import test from 'node:test';
import assert from 'node:assert/strict';
import { consoleWsUrl } from '../src/lib/api.js';
import {
  OP_STEPS, OUTCOME_TONE, appImageLabel, buildVariableChanges, extractRecoveryCommands, fmtChartLabel, fmtChartTooltipTime, fmtHealth, fmtOpKind, fmtOpOutcome, fmtOpStep, isImageVar, isManageOnly, mergeAppWithOverview, mergeOverview, pageOfOp, placeOfOp, shouldShowQueue,
} from '../src/lib/format.js';

test('shouldShowQueue hides empty or stale queues for unrelated operations', () => {
  assert.equal(shouldShowQueue(undefined, 'opaaaaaaaa'), false);
  assert.equal(shouldShowQueue(null, 'opaaaaaaaa'), false);
  assert.equal(shouldShowQueue([], 'opaaaaaaaa'), false);

  const staleQueue = [
    { id: 'oldop22222', vmid: 9901, name: 'demo', tag: '2', state: 'updated' },
    { id: 'oldop33333', vmid: 9902, name: 'other', tag: '3', state: 'skipped' },
    { id: 'oldop44444', vmid: 9903, name: 'third', tag: '4', state: 'needs-attention' },
    { id: 'oldop55555', vmid: 9904, name: 'fourth', tag: '5', state: 'refused' },
  ];
  assert.equal(shouldShowQueue(staleQueue, 'rollback22'), false);
  assert.equal(shouldShowQueue(staleQueue, 'varsop2222'), false);
  assert.equal(shouldShowQueue(staleQueue, 'createop22'), false);
});

test('shouldShowQueue shows when viewed operation is in the queue or work is waiting/running', () => {
  const finishedQueue = [
    { id: 'oldop22222', vmid: 9901, name: 'demo', tag: '2', state: 'updated' },
    { id: 'oldop33333', vmid: 9902, name: 'other', tag: '3', state: 'rolled-back' },
  ];
  assert.equal(shouldShowQueue(finishedQueue, 'oldop22222'), true);
  assert.equal(shouldShowQueue(finishedQueue, 'oldop33333'), true);

  assert.equal(
    shouldShowQueue([{ id: 'qrun222222', vmid: 9901, name: 'demo', tag: '2', state: 'running' }], 'otherop222'),
    true,
  );
  assert.equal(
    shouldShowQueue([{ id: 'qwait22222', vmid: 9901, name: 'demo', tag: '2', state: 'waiting' }], 'otherop222'),
    true,
  );
});

test('isImageVar identifies image-provided variables safely', () => {
  const vars = { env: { APP_VERSION: '1', PORT: '9000', SECRET: 'abc' }, image: ['APP_VERSION', 'PORT'] };
  assert.equal(isImageVar(vars, 'APP_VERSION'), true);
  assert.equal(isImageVar(vars, 'PORT'), true);
  assert.equal(isImageVar(vars, 'SECRET'), false);
  assert.equal(isImageVar({ env: { A: '1' } }, 'A'), false);
  assert.equal(isImageVar(null, 'A'), false);
});

test('buildVariableChanges handles custom removals and never removes image variables', () => {
  const vars = {
    revision: 'rev1',
    env: { APP_VERSION: '1', PORT: '9000', SECRET: 'old-secret' },
    image: ['APP_VERSION', 'PORT'],
  };

  // Custom variable can be removed; edits to a removed custom var are not sent in `set`.
  assert.deepEqual(
    buildVariableChanges(vars, { APP_VERSION: '1', PORT: '9000', SECRET: 'new-secret' }, ['SECRET']),
    { set: {}, remove: ['SECRET'] },
  );

  // Image variables are defensively filtered out of `remove`.
  assert.deepEqual(
    buildVariableChanges(vars, { ...vars.env }, ['PORT', 'SECRET']),
    { set: {}, remove: ['SECRET'] },
  );

  // No changes returns empty payload.
  assert.deepEqual(
    buildVariableChanges(vars, { ...vars.env }, []),
    { set: {}, remove: [] },
  );
});

test('buildVariableChanges keeps adding or overriding an image variable working', () => {
  const vars = {
    revision: 'rev1',
    env: { APP_VERSION: '1', PORT: '9000' },
    image: ['APP_VERSION', 'PORT', 'TZ'],
  };

  // Overriding an existing image variable and adding a missing image variable both appear in `set`.
  assert.deepEqual(
    buildVariableChanges(vars, { APP_VERSION: '1', PORT: '9100', TZ: 'UTC' }, []),
    { set: { PORT: '9100', TZ: 'UTC' }, remove: [] },
  );

  // Even if an image var name were somehow in removedKeys, overriding it still sends it in `set` and not in `remove`.
  assert.deepEqual(
    buildVariableChanges(vars, { APP_VERSION: '1', PORT: '9200' }, ['PORT']),
    { set: { PORT: '9200' }, remove: [] },
  );
});

test('fmtChartLabel shows HH:MM without seconds for hour/day and dates for week/month', () => {
  const iso = '2026-12-20T15:30:45Z';
  const expectedDay = String(new Date(iso).getDate()).padStart(2, '0');

  for (const r of ['hour', 'day']) {
    const lbl = fmtChartLabel(iso, r);
    assert.match(lbl, /^\d{2}:\d{2}$/, `expected HH:MM for ${r}, got ${lbl}`);
    assert.equal(lbl.split(':').length, 2);
  }

  for (const r of ['week', 'month']) {
    const lbl = fmtChartLabel(iso, r);
    assert.equal(/\d{2}:\d{2}/.test(lbl), false, `expected date only for ${r}, got ${lbl}`);
    assert.equal(lbl.includes(expectedDay), true, `expected day ${expectedDay} for ${r}, got ${lbl}`);
  }

  assert.equal(fmtChartLabel(null, 'week'), '—');
  assert.equal(fmtChartLabel('not-a-date', 'day'), 'not-a-date');
});

test('fmtChartTooltipTime includes date and HH:MM (no seconds) for week/month and HH:MM for hour/day', () => {
  const iso = '2026-12-20T15:30:45Z';
  const expectedDay = String(new Date(iso).getDate()).padStart(2, '0');

  for (const r of ['hour', 'day']) {
    const txt = fmtChartTooltipTime(iso, r);
    assert.match(txt, /^\d{2}:\d{2}$/, `expected HH:MM for ${r}, got ${txt}`);
  }

  for (const r of ['week', 'month']) {
    const txt = fmtChartTooltipTime(iso, r);
    assert.match(txt, /\d{2}:\d{2}/, `expected HH:MM in tooltip for ${r}, got ${txt}`);
    assert.equal(/\d{2}:\d{2}:\d{2}/.test(txt), false, `did not expect seconds in tooltip for ${r}, got ${txt}`);
    assert.equal(txt.includes(expectedDay), true, `expected day ${expectedDay} in tooltip for ${r}, got ${txt}`);
  }

  assert.equal(fmtChartTooltipTime('', 'month'), '—');
});

test('mergeAppWithOverview applies live fields from newer overview and preserves static detail fields', () => {
  const detailApp = {
    server: 'pve1',
    vmid: 9901,
    name: 'demo',
    status: 'running',
    uptime: 86400,
    memory: { used: 40e6, total: 128e6 },
    cpu: 0.05,
    operation: { id: 'oprun22222', kind: 'update', step: 'sync', outcome: null },
    tag: '1.0',
    update: { tag: '2.0', digest: 'sha256:new' },
    lastBackup: '2026-12-23T10:00:00Z',
    mac: 'BC:24:11:00:00:01',
    bridge: 'vmbr0',
    gateway: '192.0.2.1',
    health: { type: 'running' },
    ephemeral: ['/tmp'],
  };
  const meta = { server: 'pve1', proxmoxAsOf: '2026-12-24T03:00:00Z', hostAsOf: '2026-12-24T03:00:00Z' };
  const newerOverview = {
    sources: {
      proxmox: {
        pve1: {
          proxmox: { asOf: '2026-12-24T03:00:05Z', error: null },
          host: { asOf: '2026-12-24T03:00:06Z', error: null },
        },
      },
    },
    apps: [{
      server: 'pve2',
      vmid: 9901,
      status: 'running',
      uptime: 999,
      tag: 'WRONG-SERVER',
    }, {
      server: 'pve1',
      vmid: 9901,
      status: 'stopped',
      uptime: 0,
      memory: { used: 0, total: 128e6 },
      cpu: 0,
      operation: null,
      tag: '2.0',
      update: null,
      lastBackup: '2026-12-24T03:00:04Z',
    }],
  };

  const merged = mergeAppWithOverview(detailApp, meta, newerOverview);
  assert.equal(merged.status, 'stopped');
  assert.equal(merged.uptime, 0);
  assert.deepEqual(merged.memory, { used: 0, total: 128e6 });
  assert.equal(merged.cpu, 0);
  assert.equal(merged.operation, null);
  assert.equal(merged.tag, '2.0');
  assert.equal(merged.update, null);
  assert.equal(merged.lastBackup, '2026-12-24T03:00:04Z');
  // Static detail fields stay intact.
  assert.equal(merged.mac, 'BC:24:11:00:00:01');
  assert.equal(merged.bridge, 'vmbr0');
  assert.equal(merged.gateway, '192.0.2.1');
  assert.deepEqual(merged.health, { type: 'running' });
  assert.deepEqual(merged.ephemeral, ['/tmp']);
});

test('mergeAppWithOverview never lets an older or equal overview overwrite newer detail data', () => {
  const detailApp = {
    server: 'pve1',
    vmid: 9901,
    status: 'stopped',
    uptime: 0,
    memory: { used: 0, total: 128e6 },
    cpu: 0,
    operation: null,
    tag: '2.0',
    update: null,
    lastBackup: '2026-12-24T03:00:10Z',
  };
  const meta = { server: 'pve1', proxmoxAsOf: '2026-12-24T03:00:10Z', hostAsOf: '2026-12-24T03:00:10Z' };

  const olderOverview = {
    sources: {
      proxmox: {
        pve1: {
          proxmox: { asOf: '2026-12-24T03:00:05Z', error: null },
          host: { asOf: '2026-12-24T03:00:05Z', error: null },
        },
      },
    },
    apps: [{
      server: 'pve1',
      vmid: 9901,
      status: 'running',
      uptime: 999,
      memory: { used: 50e6, total: 128e6 },
      cpu: 0.4,
      operation: { id: 'oldop22222', kind: 'update', step: 'stop', outcome: null },
      tag: '1.0',
      update: { tag: '2.0', digest: 'sha256:old' },
      lastBackup: '2026-12-23T00:00:00Z',
    }],
  };

  assert.equal(mergeAppWithOverview(detailApp, meta, olderOverview), detailApp);

  const sameAsBaseline = {
    ...olderOverview,
    sources: {
      proxmox: {
        pve1: {
          proxmox: { asOf: '2026-12-24T03:00:10Z', error: null },
          host: { asOf: '2026-12-24T03:00:10Z', error: null },
        },
      },
    },
  };
  assert.equal(mergeAppWithOverview(detailApp, meta, sameAsBaseline), detailApp);
});

test('mergeAppWithOverview handles per-source staleness independently', () => {
  const detailApp = {
    server: 'pve1',
    vmid: 9901,
    status: 'stopped',
    uptime: 0,
    tag: '1.0',
    lastBackup: '2026-12-23T00:00:00Z',
  };
  const meta = { server: 'pve1', proxmoxAsOf: '2026-12-24T03:00:10Z', hostAsOf: '2026-12-24T03:00:10Z' };
  const mixed = {
    sources: {
      proxmox: {
        pve1: {
          proxmox: { asOf: '2026-12-24T03:00:15Z', error: null }, // newer
          host: { asOf: '2026-12-24T03:00:05Z', error: null }, // older
        },
      },
    },
    apps: [{
      server: 'pve1',
      vmid: 9901,
      status: 'running',
      uptime: 12,
      tag: '0.9',
      lastBackup: '2026-12-20T00:00:00Z',
    }],
  };

  const merged = mergeAppWithOverview(detailApp, meta, mixed);
  assert.equal(merged.status, 'running');
  assert.equal(merged.uptime, 12);
  assert.equal(merged.tag, '1.0');
  assert.equal(merged.lastBackup, '2026-12-23T00:00:00Z');
});

test('mergeOverview rejects stale overview snapshots and merges newer source fields', () => {
  const current = {
    servers: [{ id: 'pve1', name: 'pve1', version: '9.3.1', uptime: 100, host: { cpu: 0.2 } }],
    sources: {
      proxmox: {
        pve1: {
          proxmox: { asOf: '2026-12-24T03:00:10Z', error: null },
          host: { asOf: '2026-12-24T03:00:10Z', error: null },
        },
      },
    },
    apps: [{ server: 'pve1', vmid: 9901, status: 'stopped', uptime: 0, tag: '2.0', operation: null }],
    queue: [],
  };
  const allOlder = {
    servers: [{ id: 'pve1', name: 'pve1', version: '9.3.1', uptime: 90, host: { cpu: 0.9 } }],
    sources: {
      proxmox: {
        pve1: {
          proxmox: { asOf: '2026-12-24T03:00:01Z', error: null },
          host: { asOf: '2026-12-24T03:00:01Z', error: null },
        },
      },
    },
    apps: [{ server: 'pve1', vmid: 9901, status: 'running', uptime: 500, tag: '1.0', operation: { id: 'oldop22222' } }],
    queue: [],
  };
  assert.equal(mergeOverview(current, allOlder), current);

  const pveNewerHostOlder = {
    servers: [{ id: 'pve1', name: 'pve1', version: '9.3.1', uptime: 120, host: { cpu: 0.1 } }],
    sources: {
      proxmox: {
        pve1: {
          proxmox: { asOf: '2026-12-24T03:00:15Z', error: null },
          host: { asOf: '2026-12-24T03:00:05Z', error: null },
        },
      },
    },
    apps: [{ server: 'pve1', vmid: 9901, status: 'running', uptime: 5, tag: '1.0', operation: { id: 'oldop22222' } }],
    queue: [],
  };
  const merged = mergeOverview(current, pveNewerHostOlder);
  assert.equal(merged.sources.proxmox.pve1.proxmox.asOf, '2026-12-24T03:00:15Z');
  assert.equal(merged.sources.proxmox.pve1.host.asOf, '2026-12-24T03:00:10Z');
  assert.equal(merged.apps[0].status, 'running');
  assert.equal(merged.apps[0].uptime, 5);
  assert.equal(merged.apps[0].tag, '2.0');
  assert.equal(merged.apps[0].operation, null);
});

test('mergeOverview merges two Proxmox servers independently without mixing same vmid', () => {
  const prev = {
    at: '2026-12-24T03:00:10Z',
    servers: [
      { id: 'pve1', name: 'pve1', version: '9.3.1', uptime: 100, host: { cpu: 0.1 } },
      { id: 'pve2', name: 'pve2', version: '9.3.1', uptime: 200, host: { cpu: 0.2 } },
    ],
    sources: {
      proxmox: {
        pve1: { proxmox: { asOf: '2026-12-24T03:00:10Z', error: null }, host: { asOf: '2026-12-24T03:00:10Z', error: null } },
        pve2: { proxmox: { asOf: '2026-12-24T03:00:10Z', error: null }, host: { asOf: '2026-12-24T03:00:10Z', error: null } },
      },
    },
    apps: [
      { server: 'pve1', vmid: 202, name: 'vaultwarden', status: 'running', tag: '1.0' },
      { server: 'pve2', vmid: 202, name: 'paperless', status: 'running', tag: '2.0' },
    ],
    queue: [],
  };
  const next = {
    at: '2026-12-24T03:00:15Z',
    servers: [
      { id: 'pve1', name: 'pve1', version: '9.3.1', uptime: 105, host: { cpu: 0.5 } },
      { id: 'pve2', name: 'pve2', version: '9.3.1', uptime: 195, host: { cpu: 0.9 } },
    ],
    sources: {
      proxmox: {
        pve1: { proxmox: { asOf: '2026-12-24T03:00:15Z', error: null }, host: { asOf: '2026-12-24T03:00:15Z', error: null } },
        pve2: { proxmox: { asOf: '2026-12-24T03:00:05Z', error: null }, host: { asOf: '2026-12-24T03:00:05Z', error: null } },
      },
    },
    apps: [
      { server: 'pve1', vmid: 202, name: 'vaultwarden', status: 'stopped', tag: '1.1' },
      { server: 'pve2', vmid: 202, name: 'paperless', status: 'stopped', tag: '1.9' },
    ],
    queue: [],
  };
  const merged = mergeOverview(prev, next);
  const v = merged.apps.find((a) => a.server === 'pve1' && a.vmid === 202);
  const p = merged.apps.find((a) => a.server === 'pve2' && a.vmid === 202);
  assert.equal(v.status, 'stopped');
  assert.equal(v.tag, '1.1');
  assert.equal(p.status, 'running');
  assert.equal(p.tag, '2.0');
  assert.equal(merged.servers.find((s) => s.id === 'pve1').uptime, 105);
  assert.equal(merged.servers.find((s) => s.id === 'pve2').uptime, 200);
});

test('pageOfOp, placeOfOp, and consoleWsUrl scope Proxmox apps by server', () => {
  assert.equal(pageOfOp({ server: 'pve2', vmid: 202 }), '/servers/proxmox/pve2/apps/202');
  assert.equal(pageOfOp({ vmid: 202 }), null);
  assert.equal(placeOfOp({ server: 'pve2', vmid: 202 }), 'pve2 · CT 202');
  assert.equal(pageOfOp({ app: { host: 'media', name: 'radarr' } }), '/docker/media/radarr');
  const origLoc = globalThis.location;
  globalThis.location = { protocol: 'https:', host: 'nucleus.example' };
  try {
    assert.equal(consoleWsUrl('pve2', 202), 'wss://nucleus.example/api/servers/pve2/apps/202/console');
  } finally {
    globalThis.location = origLoc;
  }
});

test('isManageOnly and appImageLabel distinguish unlisted, manage-only, and registry apps', () => {
  assert.equal(isManageOnly(null), false);
  assert.equal(isManageOnly({ listed: false, image: null }), false);
  assert.equal(isManageOnly({ listed: true, image: null }), true);
  assert.equal(isManageOnly({ listed: true, image: 'docker.io/henrygd/beszel', tag: '0.21.1' }), false);

  assert.equal(appImageLabel({ listed: false, image: null }), 'Not managed by Nucleus');
  assert.equal(appImageLabel({ listed: true, image: null, tag: null }), 'No registry image · Manage only');
  assert.equal(appImageLabel({ listed: true, image: 'docker.io/henrygd/beszel', tag: '0.21.1' }), 'docker.io/henrygd/beszel:0.21.1');
  assert.equal(appImageLabel({ listed: true, image: 'docker.io/henrygd/beszel', tag: null }), 'docker.io/henrygd/beszel:—');
});

test('fmtHealth formats http, tcp, running, and missing health checks cleanly', () => {
  assert.equal(fmtHealth(null), '—');
  assert.equal(fmtHealth({ type: 'running' }), 'running');
  assert.equal(fmtHealth({ type: 'http', url: 'http://192.0.2.20:8080/health' }), 'http: http://192.0.2.20:8080/health');
  assert.equal(fmtHealth({ type: 'tcp', host: '192.0.2.20', port: 5432 }), 'tcp: 192.0.2.20:5432');
});

test('delete operation steps, labels, and outcome tone match contract', () => {
  assert.deepEqual(OP_STEPS.delete, ['check', 'backup', 'destroy', 'cleanup']);
  assert.equal(OUTCOME_TONE.deleted, 'warn');
  assert.equal(fmtOpKind('delete'), 'Delete');
  assert.equal(fmtOpOutcome('deleted'), 'Deleted');
  assert.equal(fmtOpStep('delete', 'backup'), 'Protected backup of all disks');
  assert.equal(fmtOpStep('delete', 'destroy'), 'Delete container & disks');
  assert.equal(fmtOpStep('update', 'sync'), 'sync');
});

test('extractRecoveryCommands stops at first non-command line across engine, create, and delete logs', () => {
  // engine.py explain() with trailing diagnostic text written after the commands
  const engineEvents = [
    { kind: 'line', text: 'The snapshot and the backup were kept. Check the app before starting it.' },
    { kind: 'line', text: 'Snapshot: oci-pre-abc1234567. Backup: pbs:backup/ct/9901/2026-12-23T00:00:00Z.' },
    { kind: 'line', text: 'To restore the previous version from the backup, read docs/restore.md and run on this host as root:' },
    { kind: 'line', text: 'pct restore 9901 pbs:backup/ct/9901/2026-12-23T00:00:00Z --force 1 --rootfs local-lvm:1' },
    { kind: 'line', text: 'pct set 9901 --onboot 1' },
    { kind: 'line', text: 'pct start 9901' },
    { kind: 'line', text: 'oci-console resolve abc1234567' },
    { kind: 'line', text: 'The container was left stopped because automatic rollback failed.' },
    { kind: 'line', text: 'pct status 9901' },
    { kind: 'end', text: 'Completed: needs-attention' },
  ];
  assert.equal(
    extractRecoveryCommands(engineEvents),
    [
      'pct restore 9901 pbs:backup/ct/9901/2026-12-23T00:00:00Z --force 1 --rootfs local-lvm:1',
      'pct set 9901 --onboot 1',
      'pct start 9901',
      'oci-console resolve abc1234567',
    ].join('\n'),
  );

  // create.py explain() inline command
  const createEvents = [
    { kind: 'line', text: 'Look at container 9902 on the host: pct config 9902' },
    { kind: 'line', text: 'When it is solved, run on this host as root: oci-console resolve cr34t3op12' },
    { kind: 'line', text: 'Diagnostic note that must not be copied.' },
    { kind: 'end', text: 'Completed: needs-attention' },
  ];
  assert.equal(extractRecoveryCommands(createEvents), 'oci-console resolve cr34t3op12');

  // delete.py explain() mid-destroy commands with unlock + purge + resolve + trailing note
  const deleteEvents = [
    { kind: 'line', text: 'The deletion of demo was cut short. Its backup is complete: pbs:backup/ct/9905/2026-12-24T12:00:00Z.' },
    { kind: 'line', text: 'To finish deleting it, look at what is left (pct config 9905) and run on this host as root:' },
    { kind: 'line', text: 'pct unlock 9905' },
    { kind: 'line', text: 'pct destroy 9905 --purge 1' },
    { kind: 'line', text: 'oci-console resolve d3l3t3op12' },
    { kind: 'line', text: 'Cleanup note: verify storage manually.' },
    { kind: 'end', text: 'Completed: needs-attention' },
  ];
  assert.equal(
    extractRecoveryCommands(deleteEvents),
    ['pct unlock 9905', 'pct destroy 9905 --purge 1', 'oci-console resolve d3l3t3op12'].join('\n'),
  );

  // Non-command inline text is rejected
  assert.equal(
    extractRecoveryCommands([{ kind: 'line', text: 'run on this host as root: check logs manually' }]),
    '',
  );

  // delete.py explain() fallback inline resolve
  assert.equal(
    extractRecoveryCommands([
      { kind: 'line', text: 'Number 9905 now belongs to another container. Do not delete or restore over it.' },
      { kind: 'line', text: 'When it is solved, run on this host as root: oci-console resolve d3l3t3op99' },
    ]),
    'oci-console resolve d3l3t3op99',
  );
});

test('mergeAppWithOverview propagates live uid changes from newer host source', () => {
  const detail = { server: 'pve1', vmid: 9905, uid: 'old-uid', status: 'stopped', backup_storage: 'pbs' };
  const meta = { server: 'pve1', proxmoxAsOf: '2026-12-24T10:00:00Z', hostAsOf: '2026-12-24T10:00:00Z' };
  const ov = {
    sources: {
      proxmox: {
        pve1: {
          proxmox: { asOf: '2026-12-24T10:00:05Z', error: null },
          host: { asOf: '2026-12-24T10:00:05Z', error: null },
        },
      },
    },
    apps: [{ server: 'pve1', vmid: 9905, uid: 'new-uid', status: 'stopped' }],
  };
  const merged = mergeAppWithOverview(detail, meta, ov);
  assert.equal(merged.uid, 'new-uid');
  assert.equal(merged.backup_storage, 'pbs');
});
