// Checks made on every request before anything else.
// Adapted from Tandem (MIT, https://github.com/serversathome/tandem).
import net from 'node:net';
import { Problem } from './errors.js';

const LIMIT = 1 << 20;

export const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function hostName(req) {
  const h = String(req.headers.host || '').toLowerCase();
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']'));
  return h.replace(/:\d+$/, '');
}

// Only addresses, localhost and the names listed: another site cannot point its own name here.
export function hostAllowed(req, allowed = []) {
  const name = hostName(req);
  return !!name && (net.isIP(name) > 0 || name === 'localhost' || allowed.some((a) => a.toLowerCase() === name));
}

export function sameOrigin(req) {
  if (req.headers.origin === undefined) return true;
  try {
    return new URL(req.headers.origin).host.toLowerCase() === String(req.headers.host || '').toLowerCase();
  } catch {
    return false;
  }
}

// A page of another site can send neither this header nor this content type.
export function checkWrite(req) {
  const ours = req.headers['x-oci-console'] === '1' && /^application\/json\b/.test(req.headers['content-type'] || '');
  if (!ours || !sameOrigin(req)) throw new Problem(403, 'Request blocked: it did not come from this console.');
}

export async function readJson(req, { list = false } = {}) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) { // still able to answer when it is refused
    size += chunk.length;
    if (size > LIMIT) throw new Problem(413, 'The request is too large.');
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new Problem(400, 'The request is not valid JSON.');
  }
  if (!value || typeof value !== 'object' || (Array.isArray(value) && !list)) throw new Problem(400, 'The request is not valid.');
  return value;
}
