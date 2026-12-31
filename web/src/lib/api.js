// HTTP API client following docs/api.md exactly.

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

export function makeOpId() {
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < 10; i++) out += BASE32[bytes[i] % 32];
  return out;
}

export class ApiError extends Error {
  constructor(status, message) {
    super(message || `Request failed (${status})`);
    this.status = status;
  }
}

let unauthorizedHandler = null;
export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = fn;
}

let connectionLostHandler = null;
export function setConnectionLostHandler(fn) {
  connectionLostHandler = fn;
}

async function request(method, path, body, signal) {
  const isWrite = method !== 'GET' && method !== 'HEAD';
  const headers = {};
  if (isWrite) {
    headers['Content-Type'] = 'application/json';
    headers['X-OCI-Console'] = '1';
  }
  let res;
  try {
    res = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      body: isWrite ? JSON.stringify(body ?? {}) : undefined,
      cache: 'no-store',
      signal,
    });
  } catch {
    if (!signal?.aborted) connectionLostHandler?.(0, path);
    throw new ApiError(0, 'Cannot reach the console server. Check your network connection.');
  }

  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    try { data = await res.json(); } catch { data = null; }
  }

  if (!res.ok) {
    if ((res.status === 502 || res.status === 503 || res.status === 504) && !signal?.aborted) {
      connectionLostHandler?.(res.status, path);
    }
    if (res.status === 401 && unauthorizedHandler && !path.startsWith('/api/login') && !path.startsWith('/api/setup')) {
      unauthorizedHandler();
    }
    throw new ApiError(res.status, data?.error || `Request failed with status ${res.status}.`);
  }
  return data;
}

export const api = {
  get: (path, { signal } = {}) => request('GET', path, undefined, signal),
  post: (path, body) => request('POST', path, body),
  put: (path, body) => request('PUT', path, body),
  del: (path, body) => request('DELETE', path, body),
};

export function consoleWsUrl(server, vmid) {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/api/servers/${encodeURIComponent(server)}/apps/${encodeURIComponent(vmid)}/console`;
}
