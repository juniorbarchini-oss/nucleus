// Accounts and sessions. There is no way to switch sign-in off.
// Adapted from Tandem (MIT, https://github.com/serversathome/tandem).
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { Problem } from './errors.js';

const MINUTE = 60000;
const DAY = 24 * 60 * MINUTE;
const SESSION = 30 * DAY;
const SETUP = 15 * MINUTE;
const LOCK = 15 * MINUTE;
const LOCK_AFTER = 5; // wrong passwords for one account
const ADDRESS_LIMIT = 30; // wrong passwords from one address
const COOKIE = 'oci_console_session';
const NAME = /^[a-z0-9][a-z0-9._@-]{0,63}$/i;
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 << 20 };

const scrypt = promisify(crypto.scrypt);
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const random = (bytes) => crypto.randomBytes(bytes).toString('base64url');
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

async function hashPassword(password) {
  const salt = random(16);
  return `${salt}$${(await scrypt(password, salt, 32, SCRYPT)).toString('base64url')}`;
}
async function checkPassword(password, stored) {
  const [salt, key] = stored.split('$');
  return same(await scrypt(String(password ?? ''), salt, 32, SCRYPT), Buffer.from(key, 'base64url'));
}
const NOBODY = await hashPassword(random(12)); // an unknown name costs as much time as a wrong password

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32(bytes) {
  const bits = [...bytes].map((b) => b.toString(2).padStart(8, '0')).join('');
  return bits.match(/.{1,5}/g).map((five) => B32[parseInt(five.padEnd(5, '0'), 2)]).join('');
}
function unbase32(text) {
  const bits = [...text].map((c) => B32.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from(bits.match(/.{8}/g).map((byte) => parseInt(byte, 2)));
}
// RFC 6238: 6 digits, 30 seconds, SHA-1, as authenticator apps expect.
export function totp(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', unbase32(secret)).update(counter).digest();
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
}

export function makeAuth({ store, now = Date.now }) {
  const started = now();
  const db = store.read('users', { users: [], sessions: {} });
  if (!Array.isArray(db.users) || !db.sessions) throw new Error('users.json is damaged. Restore it from a backup.');
  const save = () => store.write('users', db);
  const find = (name) => db.users.find((u) => u.name.toLowerCase() === String(name ?? '').toLowerCase());
  const shown = (u) => ({ name: u.name, role: u.role, twoFactor: !!u.totp, created: u.created, lastSeen: u.lastSeen || null });
  const pending = new Map(); // sign-ins waiting for their two-factor code

  const failures = new Map();
  const recent = (key) => (failures.get(key) || []).filter((t) => now() - t < LOCK);
  const failed = (...keys) => keys.forEach((key) => failures.set(key, [...recent(key), now()]));
  function mayTry(req, name) {
    if (recent(`a:${req.socket.remoteAddress}`).length >= ADDRESS_LIMIT) throw new Problem(429, 'Too many wrong passwords from this address. Wait 15 minutes.');
    if (recent(`u:${name}`).length >= LOCK_AFTER) throw new Problem(429, 'This account is locked for 15 minutes after 5 wrong passwords.');
  }

  function goodPassword(password) {
    if (typeof password !== 'string' || password.length < 10) throw new Problem(400, 'Use a password of at least 10 characters.');
    if (password.length > 200) throw new Problem(400, 'Use a password of at most 200 characters.');
    return password;
  }
  function goodCode(u, secret, code) {
    const text = String(code ?? '').replace(/\s/g, '');
    const current = Math.floor(now() / 30000);
    const step = [current - 1, current, current + 1].find((s) => s > (u.lastStep || 0) && same(Buffer.from(totp(secret, s)), Buffer.from(text)));
    if (step) u.lastStep = step; // a code cannot be used twice
    return !!step;
  }

  const token = (req) => new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]{20,})`).exec(req.headers.cookie || '')?.[1];
  function cookie(req, res, value, seconds) {
    const secure = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
    res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${secure ? '; Secure' : ''}`);
  }
  function open(req, res, u) {
    const value = random(32);
    for (const [key, s] of Object.entries(db.sessions)) if (s.until < now()) delete db.sessions[key];
    db.sessions[sha(value)] = { name: u.name, until: now() + SESSION, at: now() };
    u.lastSeen = now();
    save();
    cookie(req, res, value, SESSION / 1000);
    return { user: shown(u) };
  }
  const endSessions = (u) => {
    for (const [key, s] of Object.entries(db.sessions)) if (s.name === u.name) delete db.sessions[key];
  };
  async function add(name, password, role) {
    if (!NAME.test(String(name ?? ''))) throw new Problem(400, 'Use a user name of letters, numbers, dots, dashes or @.');
    if (!['admin', 'viewer'].includes(role)) throw new Problem(400, 'The role must be admin or viewer.');
    const hash = await hashPassword(goodPassword(password));
    if (find(name)) throw new Problem(400, 'That user already exists.');
    const u = { name, role, hash, created: now() };
    db.users.push(u);
    return u;
  }
  const existing = (name) => {
    const u = find(name);
    if (!u) throw new Problem(404, 'That user does not exist.');
    return u;
  };
  const keepAnAdmin = (u) => {
    if (u.role === 'admin' && db.users.filter((x) => x.role === 'admin').length < 2) throw new Problem(400, 'The console needs at least one admin.');
  };

  return {
    user(req) {
      const value = token(req);
      const s = value && db.sessions[sha(value)];
      const u = s && s.until >= now() && find(s.name);
      if (!u) return null;
      if (now() - s.at > 60 * MINUTE) { // renewed while used, at most once an hour
        s.at = u.lastSeen = now();
        s.until = now() + SESSION;
        save();
      }
      return shown(u);
    },
    state: () => ({ setup: !db.users.length, setupOpen: !db.users.length && now() - started < SETUP }),
    async setup(req, res, { name, password }) {
      const closed = () => { if (db.users.length) throw new Problem(403, 'An admin already exists. Sign in instead.'); };
      closed();
      if (now() - started >= SETUP) throw new Problem(403, 'The first admin can only be created in the first 15 minutes. Restart the console and try again.');
      const hash = await hashPassword(goodPassword(password)); // before looking again: two requests may race
      closed();
      if (!NAME.test(String(name ?? ''))) throw new Problem(400, 'Use a user name of letters, numbers, dots, dashes or @.');
      db.users.push({ name, role: 'admin', hash, created: now() });
      return open(req, res, find(name));
    },
    async login(req, res, { name, password, token: ticket, code }) {
      const address = `a:${req.socket.remoteAddress}`;
      if (ticket !== undefined) {
        const p = pending.get(ticket);
        const u = p && p.until > now() && find(p.name);
        if (!u?.totp) throw new Problem(401, 'That sign-in took too long. Start again.');
        const key = u.name.toLowerCase();
        mayTry(req, key);
        if (!goodCode(u, u.totp, code)) {
          failed(address, `u:${key}`);
          throw new Problem(401, 'That code is not right.');
        }
        pending.delete(ticket);
        return open(req, res, u);
      }
      const key = String(name ?? '').toLowerCase().slice(0, 64);
      mayTry(req, key);
      failed(address, `u:${key}`); // counted before the slow check, so parallel guesses do not slip through
      const u = find(name);
      if (!(await checkPassword(password, u ? u.hash : NOBODY)) || !u) throw new Problem(401, 'That user name and password do not match.');
      failures.delete(`u:${key}`);
      failures.set(address, recent(address).slice(0, -1));
      if (!u.totp) return open(req, res, u);
      for (const [k, p] of pending) if (p.until < now()) pending.delete(k);
      const value = random(24);
      pending.set(value, { name: u.name, until: now() + 5 * MINUTE });
      return { needCode: true, token: value };
    },
    logout(req, res) {
      delete db.sessions[sha(token(req))];
      save();
      cookie(req, res, '', 0);
      return { ok: true };
    },
    async changePassword(me, { current, password }) {
      const u = existing(me.name);
      if (!(await checkPassword(current, u.hash))) throw new Problem(400, 'Your current password is not right.');
      u.hash = await hashPassword(goodPassword(password));
      endSessions(u);
      save();
      return { ok: true };
    },
    startTwoFactor(me) {
      const u = existing(me.name);
      const secret = base32(crypto.randomBytes(20));
      u.pendingTotp = { secret, until: now() + 10 * MINUTE };
      save();
      return { secret, uri: `otpauth://totp/${encodeURIComponent(`Nucleus:${u.name}`)}?secret=${secret}&issuer=Nucleus` };
    },
    confirmTwoFactor(me, { code }) {
      const u = existing(me.name);
      if (!u.pendingTotp || u.pendingTotp.until < now()) throw new Problem(400, 'Start again: the setup expired.');
      if (!goodCode(u, u.pendingTotp.secret, code)) throw new Problem(400, 'That code is not right. Check the time on your phone.');
      u.totp = u.pendingTotp.secret;
      delete u.pendingTotp;
      save();
      return { ok: true };
    },
    async stopTwoFactor(me, { password }) {
      const u = existing(me.name);
      if (!(await checkPassword(password, u.hash))) throw new Problem(400, 'Your password is not right.');
      delete u.totp;
      save();
      return { ok: true };
    },
    users: () => db.users.map(shown),
    async addUser({ name, password, role }) {
      await add(name, password, role);
      save();
      return this.users();
    },
    async changeUser(name, { role, password, resetTwoFactor }) {
      const u = existing(name);
      const hash = password === undefined ? null : await hashPassword(goodPassword(password));
      if (role !== undefined && role !== u.role) {
        if (!['admin', 'viewer'].includes(role)) throw new Problem(400, 'The role must be admin or viewer.');
        keepAnAdmin(u);
        u.role = role;
      }
      if (hash) {
        u.hash = hash;
        endSessions(u);
      }
      if (resetTwoFactor) delete u.totp;
      save();
      return this.users();
    },
    removeUser(me, name) {
      const u = existing(name);
      keepAnAdmin(u);
      if (u.name === me.name) throw new Problem(400, 'You cannot remove yourself.');
      endSessions(u);
      db.users.splice(db.users.indexOf(u), 1);
      save();
      return this.users();
    },
  };
}
