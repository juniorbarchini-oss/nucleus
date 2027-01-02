// The AI agents that may use this console: one token each, and what they did lately. Only the hash of a
// token is kept; the token itself is shown once. Adapted from Tandem (MIT, https://github.com/serversathome/tandem).
import crypto from 'node:crypto';
import { Problem } from './errors.js';

const MOST = 20;
const REMEMBER = 200;
const HOUR = 3600e3;
const NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u;
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

export function makeAgents({ store, now = Date.now }) {
  const db = store.read('agents', { tokens: [], activity: [] });
  if (!Array.isArray(db.tokens) || !Array.isArray(db.activity)) throw new Error('agents.json is damaged. Restore it from a backup.');
  const save = () => store.write('agents', db);
  const shown = ({ id, name, created, lastUsed = null }) => ({ id, name, created, lastUsed });
  return {
    list: () => ({ tokens: db.tokens.map(shown), activity: db.activity }),
    create({ name }) {
      const text = typeof name === 'string' ? name.trim() : '';
      if (!NAME.test(text)) throw new Problem(400, 'Use a name of up to 40 letters, numbers, spaces, dots or dashes.');
      if (db.tokens.some((t) => t.name.toLowerCase() === text.toLowerCase())) throw new Problem(400, 'There is already a token with that name.');
      if (db.tokens.length >= MOST) throw new Problem(400, `There can be ${MOST} tokens at most.`);
      const token = `nucleus_${crypto.randomBytes(32).toString('base64url')}`;
      const made = { id: crypto.randomBytes(6).toString('hex'), name: text, hash: sha(token), created: now() };
      db.tokens.push(made);
      save();
      return { ...shown(made), token };
    },
    remove(id) {
      const at = db.tokens.findIndex((t) => t.id === id);
      if (at < 0) throw new Problem(404, 'That token no longer exists.');
      db.tokens.splice(at, 1);
      save();
      return this.list();
    },
    // Who sends this request, or null.
    of(req) {
      const token = /^Bearer (nucleus_[\w-]{20,})$/i.exec(req.headers.authorization ?? '')?.[1];
      const found = token && db.tokens.find((t) => t.hash === sha(token));
      if (!found) return null;
      if (now() - (found.lastUsed ?? 0) > HOUR) {
        found.lastUsed = now();
        save();
      }
      return shown(found);
    },
    note(entry) {
      db.activity = [{ at: now(), ...entry }, ...db.activity].slice(0, REMEMBER);
      save();
    },
  };
}
