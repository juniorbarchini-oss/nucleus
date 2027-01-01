import test from 'node:test';
import assert from 'node:assert/strict';
import { matchRoute } from '../src/lib/router.js';
import {
  OP_STEPS,
  OUTCOME_TONE,
  fmtOpKind,
  fmtOpOutcome,
  fmtOpStep,
  mergeOverview,
  offlineTime,
  pageOfOp,
  placeOfOp,
} from '../src/lib/format.js';
import { checkAllSummary } from '../src/lib/version.js';
import {
  findSystemForDockerHost,
  hasPendingSystemItems,
  opBelongsToServer,
  systemAttentionItems,
  systemCountParts,
  systemKept,
  systemNeedsRestartAfterOp,
  systemPath,
  systemPlaceLabel,
  systemRestartDetails,
  systemRestartWarning,
  systemStatus,
  systemsForProxmox,
  systemsPendingCount,
} from '../src/lib/systems.js';

test('router matches /systems/:system safely', () => {
  assert.deepEqual(matchRoute('/systems/docker.hpbian'), { page: 'system', system: 'docker.hpbian' });
  assert.deepEqual(matchRoute('/systems/lxc.pve1.104'), { page: 'system', system: 'lxc.pve1.104' });
  assert.equal(matchRoute('/systems/%2e%2e').page, 'notfound');
  assert.equal(systemPath('lxc.pve1.104'), '/systems/lxc.pve1.104');
});

test('system helpers distinguish Docker hosts, Proxmox containers, and server activity', () => {
  const systems = [
    { id: 'docker.hpbian', host: 'hpbian', name: 'hpbian', running: true, waiting: 12, security: 2, checkedAt: '2026-12-31T18:00:00Z', restart: { kernel: '6.12.22', programs: ['dockerd'], asked: true } },
    { id: 'lxc.pve1.104', server: 'pve1', vmid: 104, name: 'link', running: true, waiting: 72, security: 48, checkedAt: '2026-12-31T18:00:00Z', restart: null },
    { id: 'lxc.pve1.105', server: 'pve1', vmid: 105, name: 'semaphore', running: true, waiting: 0, security: 0, checkedAt: '2026-12-31T18:00:00Z', restart: null },
    { id: 'lxc.pve2.201', server: 'pve2', vmid: 201, name: 'dns2', running: true, waiting: 3, security: 1, checkedAt: '2026-12-31T18:00:00Z', restart: null },
  ];

  assert.equal(findSystemForDockerHost(systems, 'hpbian')?.id, 'docker.hpbian');
  assert.equal(findSystemForDockerHost(systems, 'edge'), null);
  assert.deepEqual(systemsForProxmox(systems, 'pve1').map((s) => s.name), ['link', 'semaphore']);
  assert.equal(systemPlaceLabel(systems[0]), 'Docker host');
  assert.equal(systemPlaceLabel(systems[1], 'Primary'), 'Primary · CT 104');

  const pveEntry = { kind: 'oci', serverId: 'pve1', name: 'pve1' };
  const hpbianEntry = { kind: 'docker', name: 'hpbian' };
  assert.equal(opBelongsToServer({ system: 'lxc.pve1.104' }, pveEntry), true);
  assert.equal(opBelongsToServer({ system: 'lxc.pve2.201' }, pveEntry), false);
  assert.equal(opBelongsToServer({ system: 'docker.hpbian' }, pveEntry), false);
  assert.equal(opBelongsToServer({ system: 'docker.hpbian' }, hpbianEntry), true);
  assert.equal(opBelongsToServer({ system: 'docker.edge' }, hpbianEntry), false);
});

test('systemStatus and systemCountParts cover all states accurately', () => {
  assert.deepEqual(
    systemCountParts({ waiting: 72, security: 48, checkedAt: '2026-12-31T18:00:00Z' }),
    { waiting: 72, security: 48, checked: true, hasSecurity: true, mainText: '72 updates', securityText: '48 security' },
  );
  assert.deepEqual(
    systemCountParts({ waiting: 5, security: 0, checkedAt: '2026-12-31T18:00:00Z' }),
    { waiting: 5, security: 0, checked: true, hasSecurity: false, mainText: '5 updates', securityText: null },
  );
  assert.equal(systemCountParts({ waiting: 0, security: 0, checkedAt: null, error: null }).mainText, 'Not checked yet');
  assert.equal(systemCountParts({ waiting: 0, security: 0, checkedAt: null, error: 'DNS failed' }).mainText, 'Check failed');
  assert.equal(systemCountParts({ waiting: 0, security: 0, checkedAt: '2026-12-31T18:00:00Z' }).mainText, 'Up to date');

  // Running op disables actions
  const busy = systemStatus({ running: true, checkedAt: 'x', waiting: 3, operation: { id: 'a', kind: 'system-update', outcome: null } });
  assert.equal(busy.key, 'running-op');
  assert.equal(busy.canUpdate, false);
  assert.equal(busy.canCheck, false);
  assert.equal(busy.canRestart, false);

  // Stopped disables actions
  const off = systemStatus({ running: false, checkedAt: 'x', waiting: 3, restart: { asked: true } });
  assert.equal(off.key, 'stopped');
  assert.equal(off.canUpdate, false);
  assert.equal(off.canRestart, false);
  assert.equal(off.canCheck, false);

  // Broken stays updatable even with 0 waiting packages
  const broken = systemStatus({ running: true, checkedAt: 'x', waiting: 0, broken: true });
  assert.equal(broken.key, 'broken');
  assert.equal(broken.tone, 'bad');
  assert.equal(broken.canUpdate, true);

  // Failed check without previous checkedAt is bad, with previous checkedAt is warn
  assert.equal(systemStatus({ running: true, checkedAt: null, error: 'boom' }).tone, 'bad');
  assert.equal(systemStatus({ running: true, checkedAt: 'x', error: 'boom' }).tone, 'warn');

  // Unchecked
  assert.equal(systemStatus({ running: true, checkedAt: null, error: null }).key, 'unchecked');

  // Restart pending
  const rest = systemStatus({ running: true, checkedAt: 'x', waiting: 0, restart: { kernel: '6.12' } });
  assert.equal(rest.key, 'restart');
  assert.equal(rest.canRestart, true);

  // Security updates
  assert.equal(systemStatus({ running: true, checkedAt: 'x', waiting: 3, security: 1 }).tone, 'bad');

  // Packages not installed (kept) when waiting is 0
  const kept = systemStatus({ running: true, checkedAt: 'x', waiting: 0, kept: ['nginx'] });
  assert.equal(kept.key, 'kept');
  assert.equal(kept.label, '1 not installed');
  assert.equal(kept.tone, '');
  assert.deepEqual(kept.kept, ['nginx']);
  assert.equal(systemCountParts({ running: true, checkedAt: 'x', waiting: 0, kept: ['nginx'] }).mainText, '1 not installed');
  assert.equal(systemCountParts({ running: true, checkedAt: 'x', waiting: 0, kept: ['nginx', 'php'] }).mainText, '2 not installed');
  assert.equal(systemStatus({ running: true, checkedAt: 'x', waiting: 0, kept: [] }).key, 'current');
  assert.equal(systemStatus({ running: true, checkedAt: 'x', waiting: 0 }).key, 'current');
  assert.deepEqual(systemKept({ kept: ['nginx', ''] }), ['nginx']);
  assert.deepEqual(systemKept({}), []);
  assert.equal(hasPendingSystemItems([{ running: true, checkedAt: 'x', waiting: 0, kept: ['nginx'] }]), true);
});

test('restart details, warnings, and post-update restart detection', () => {
  const details = systemRestartDetails({ kernel: '6.12.22', programs: ['dockerd', 'sshd'], asked: true });
  assert.equal(details.length, 3);
  assert.match(details[0], /6\.12\.22/);
  assert.match(details[1], /dockerd, sshd/);

  const hostWarn = systemRestartWarning({ host: 'hpbian', name: 'hpbian' }, { self: { host: 'hpbian' } });
  assert.match(hostWarn[0], /All Docker containers/);
  assert.match(hostWarn[1], /runs on this host/);

  const ctWarn = systemRestartWarning({ server: 'pve1', vmid: 104, name: 'link' });
  assert.equal(ctWarn.length, 1);

  // Restart notice follows live system state in overview, not old op text
  const oldUpdateAskingRestart = { kind: 'system-update', outcome: 'updated', detail: 'Everything was installed. link was not restarted: restart it.' };
  assert.equal(systemNeedsRestartAfterOp(oldUpdateAskingRestart, { restart: { asked: true } }), true);
  assert.equal(systemNeedsRestartAfterOp(oldUpdateAskingRestart, { restart: null }), false);
  assert.equal(systemNeedsRestartAfterOp(oldUpdateAskingRestart, null), null);
  assert.equal(systemNeedsRestartAfterOp({ kind: 'system-update', outcome: 'updated', detail: 'Everything was installed. No restart is needed.' }, { restart: { asked: true } }), true);
  assert.equal(systemNeedsRestartAfterOp({ kind: 'system-update', outcome: 'updated', detail: 'Everything was installed. No restart is needed.' }, { restart: null }), false);
  assert.equal(systemNeedsRestartAfterOp({ kind: 'system-update', outcome: 'failed', detail: '' }, { restart: { asked: true } }), null);
});

test('system operations format cleanly without app or vmid', () => {
  const upd = { id: 'op1', kind: 'system-update', system: 'lxc.pve1.104', name: 'link', vmid: null, step: 'install', outcome: 'updated' };
  const rst = { id: 'op2', kind: 'system-restart', system: 'docker.hpbian', name: 'hpbian', vmid: null, step: 'restart', outcome: 'restarted' };
  const fail = { id: 'op3', kind: 'system-update', system: 'docker.hpbian', name: 'hpbian', vmid: null, step: 'install', outcome: 'failed' };

  assert.deepEqual(OP_STEPS['system-update'], ['install']);
  assert.deepEqual(OP_STEPS['system-restart'], ['restart']);
  assert.equal(fmtOpKind(upd.kind), 'System update');
  assert.equal(fmtOpKind(rst.kind), 'Restart');
  assert.equal(fmtOpOutcome(upd.outcome), 'Updated');
  assert.equal(fmtOpOutcome(rst.outcome), 'Restarted');
  assert.equal(fmtOpOutcome(fail.outcome), 'Failed');
  assert.equal(OUTCOME_TONE.restarted, 'good');
  assert.equal(OUTCOME_TONE.failed, 'bad');
  assert.equal(fmtOpStep('system-update', 'install'), 'Install updates');
  assert.equal(fmtOpStep('system-restart', 'restart'), 'Restart system');
  assert.equal(placeOfOp(upd), 'pve1 · CT 104 (Debian)');
  assert.equal(placeOfOp(rst), 'hpbian · Debian host');
  assert.equal(pageOfOp(upd), '/systems/lxc.pve1.104');
  assert.equal(pageOfOp(rst), '/systems/docker.hpbian');

  assert.deepEqual(offlineTime(upd, [{ t: '2026-12-31T10:00:00Z', step: 'install', kind: 'step' }], Date.parse('2026-12-31T10:01:00Z')), { offline: false, seconds: null });
  assert.deepEqual(offlineTime({ ...rst, outcome: null }, [{ t: '2026-12-31T10:00:00Z', step: 'restart', kind: 'step' }], Date.parse('2026-12-31T10:00:30Z')), { offline: true, seconds: 30 });
});

test('mergeOverview preserves systems and respects snapshot timestamps', () => {
  const prev = {
    at: '2026-12-31T18:00:00Z',
    servers: [{ id: 'pve1', name: 'pve1', version: '9.3', uptime: 100, host: null }],
    apps: [],
    docker: [],
    systems: [{ id: 'docker.hpbian', name: 'hpbian', waiting: 12 }],
    sources: {
      proxmox: { pve1: { proxmox: { asOf: '2026-12-31T18:00:00Z', error: null }, host: { asOf: '2026-12-31T18:00:00Z', error: null } } },
      docker: {},
    },
    queue: [],
  };
  const newer = {
    ...prev,
    at: '2026-12-31T18:01:00Z',
    systems: [{ id: 'docker.hpbian', name: 'hpbian', waiting: 0 }],
  };
  const mergedNewer = mergeOverview(prev, newer);
  assert.equal(mergedNewer.systems[0].waiting, 0);

  const older = {
    ...prev,
    at: '2026-12-31T17:59:00Z',
    systems: [{ id: 'docker.hpbian', name: 'hpbian', waiting: 99 }],
  };
  const mergedOlder = mergeOverview(newer, older);
  assert.equal(mergedOlder.systems[0].waiting, 0);
});

test('pending helpers, attention items, and checkAllSummary cover Debian systems', () => {
  const systems = [
    { id: 'docker.hpbian', host: 'hpbian', name: 'hpbian', waiting: 12, security: 2, restart: { asked: true }, checkedAt: 'x' },
    { id: 'lxc.pve1.105', server: 'pve1', vmid: 105, name: 'semaphore', waiting: 0, security: 0, checkedAt: 'x' },
  ];
  assert.equal(systemsPendingCount(systems), 1);
  assert.equal(hasPendingSystemItems(systems), true);
  assert.equal(hasPendingSystemItems([systems[1]]), false);
  assert.equal(systemAttentionItems(systems).some((it) => it.severity === 'bad' && /2 security/.test(it.title)), true);
  assert.equal(systemAttentionItems(systems).some((it) => it.severity === 'warn' && /restart pending/.test(it.title)), true);

  const ok = (value) => ({ status: 'fulfilled', value });
  const fail = { status: 'rejected', reason: new Error('timeout') };
  const sysFail = checkAllSummary(ok({ checked: [] }), ok({ available: false, latest: '1.3.0', error: null }), fail);
  assert.equal(sysFail.tone, 'bad');
  assert.match(sysFail.text, /Debian systems could not be checked/);
  const sysWarn = checkAllSummary(ok({ checked: [] }), ok({ available: false, latest: '1.3.0', error: null }), ok({ systems: [{ error: 'apt failed' }] }));
  assert.equal(sysWarn.tone, 'warn');
  assert.match(sysWarn.text, /1 warning/);
});
