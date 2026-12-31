// Release check metadata, self-update eligibility, safe release notes parsing, and restart helpers.

import { APP_NAME } from './brand.js';

export const NUCLEUS_REPOSITORY = 'juniorbarchini-oss/nucleus';
export const NUCLEUS_IMAGE = `ghcr.io/${NUCLEUS_REPOSITORY}`;
export const NUCLEUS_REPO_URL = `https://github.com/${NUCLEUS_REPOSITORY}`;
export const NUCLEUS_THIRD_PARTY_URL = `${NUCLEUS_REPO_URL}/blob/main/THIRD_PARTY.md`;
export const MANUAL_UPDATE_CMD = 'docker compose pull && docker compose up -d';

export const RESTART_TIMEOUT_MS = 5 * 60 * 1000;
export const RESTART_POLL_MS = 2000;
export const SELF_RESTART_KEY = 'nucleus-self-restart';

export const canSelfUpdate = (app) => app?.image === NUCLEUS_IMAGE;

export function safeExternalUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null;
  } catch {
    return null;
  }
}

// Parse simple markdown release notes into plain-text blocks; never produces HTML.
export function parseNotes(notes) {
  if (typeof notes !== 'string' || !notes.trim()) return [];
  const blocks = [];
  let bullets = null;
  const flushBullets = () => {
    if (bullets?.length) {
      blocks.push({ kind: 'list', items: bullets });
      bullets = null;
    }
  };
  for (const raw of notes.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line) {
      flushBullets();
      continue;
    }
    const heading = line.match(/^#{1,6}\s+(.+)$/);
    if (heading) {
      flushBullets();
      blocks.push({ kind: 'heading', text: heading[1].trim() });
      continue;
    }
    const bullet = line.match(/^[-*•]\s+(.+)$/);
    if (bullet) {
      if (!bullets) bullets = [];
      bullets.push(bullet[1].trim());
      continue;
    }
    flushBullets();
    blocks.push({ kind: 'text', text: line });
  }
  flushBullets();
  return blocks;
}

const PROGRAM_STATES = {
  current: { label: 'Up to date', tone: 'good' },
  waiting: { label: 'Waiting', tone: 'info' },
  updating: { label: 'Updating…', tone: 'accent' },
  failed: { label: 'Update failed', tone: 'bad' },
  'by-hand': { label: 'Update by hand', tone: 'warn' },
};

export function formatProgramState(program) {
  if (!program) return null;
  const meta = PROGRAM_STATES[program.state] || { label: String(program.state || 'Unknown'), tone: '' };
  return {
    version: program.version ?? null,
    state: program.state ?? null,
    label: meta.label,
    tone: meta.tone,
    error: program.error ?? null,
  };
}

export function isSelfUpdateTarget(op, overview, version) {
  if (!op || !op.app) return false;
  const { host, name } = op.app;
  if (!host) return false;
  const containers = Array.isArray(op.containers) && op.containers.length ? op.containers : (name ? [name] : []);
  if (version?.self?.host === host && containers.includes(version.self.name)) return true;
  return Boolean((overview?.docker || []).some((a) => a.self && a.host === host && containers.includes(a.name)));
}

export function dockerLogsCommand(name) {
  const safe = typeof name === 'string' && /^[A-Za-z0-9][\w.-]*$/.test(name.trim()) ? name.trim() : 'nucleus';
  return `docker logs ${safe}`;
}

export function decideRestartStep({ startedAt, now, healthy, timeoutMs = RESTART_TIMEOUT_MS }) {
  if (healthy) return 'reload';
  if (typeof startedAt === 'number' && now - startedAt >= timeoutMs) return 'timeout';
  return 'wait';
}

export function readSelfRestart(storage) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(SELF_RESTART_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.opId !== 'string' || !parsed.opId) return null;
    return {
      opId: parsed.opId,
      host: typeof parsed.host === 'string' ? parsed.host : '',
      name: typeof parsed.name === 'string' ? parsed.name : '',
      fromVersion: typeof parsed.fromVersion === 'string' ? parsed.fromVersion : null,
      startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : Date.now(),
      restarting: Boolean(parsed.restarting),
    };
  } catch {
    return null;
  }
}

export function writeSelfRestart(storage, value) {
  if (!storage) return;
  try {
    if (!value) storage.removeItem(SELF_RESTART_KEY);
    else storage.setItem(SELF_RESTART_KEY, JSON.stringify(value));
  } catch {}
}

export function restartTargetUrl(opId) {
  return opId ? `/operations/${encodeURIComponent(opId)}` : '/';
}

export function selfUpdateRoute(version) {
  const host = version?.self?.host;
  const name = version?.self?.name;
  const latest = version?.latest;
  if (!host || !name || !latest) return null;
  return `/docker/${encodeURIComponent(host)}/${encodeURIComponent(name)}/review?tag=${encodeURIComponent(latest)}`;
}

// True when a container row is already represented by the dedicated Nucleus panel on Updates.
export function isNucleusUpdateRow(app, version) {
  return Boolean(
    app?.self
    && version?.available
    && version?.latest
    && app?.update?.tag === version.latest,
  );
}

// What to say after "Check all". Each argument is a result of Promise.allSettled.
export function checkAllSummary(apps, own) {
  const failed = apps.status === 'rejected';
  const warnings = failed ? 0 : (apps.value?.checked || []).filter((c) => c.error).length;
  const version = own.status === 'fulfilled' ? own.value : null;
  const ownFailed = !version || Boolean(version.error);
  const said = [];
  if (failed) said.push(`The apps could not be checked: ${apps.reason?.message || 'unknown error'}`);
  else if (warnings) said.push(`Checked with ${warnings} warning(s).`);
  else said.push(ownFailed ? 'Checked all servers for updates.' : `Checked all servers and ${APP_NAME} for updates.`);
  if (ownFailed) said.push(`${APP_NAME} itself could not be checked.`);
  else if (version.available && version.latest) said.push(`${APP_NAME} ${version.latest} is available.`);
  return { text: said.join(' '), tone: failed ? 'bad' : warnings || ownFailed ? 'warn' : 'good' };
}
