import test from 'node:test';
import assert from 'node:assert/strict';
import { Problem } from '../errors.js';
import { explain } from '../registry.js';

const said = (end) => new Problem(502, `skopeo list-tags exited with 1: time="2026-12-25T15:45:28-03:00" level=fatal msg="Error listing repository tags: ${end}"`);

test('a refusal of the registry is told in plain words', () => {
  for (const [end, words] of [
    ['fetching tags list: requested access to the resource is denied', /does not give a\/b\. It is private, or it was built/],
    ['Requesting bearer token: invalid status code from registry 403 (Forbidden)', /It is private/],
    ['fetching tags list: toomanyrequests: You have reached your unauthenticated pull rate limit', /too many requests/],
    ['fetching tags list: name unknown: repository name not known to registry', /does not have a\/b/],
    ['pinging container registry r: Get "https://user:key@r/v2/": dial tcp: lookup r: no such host', /did not answer/],
    ['pinging container registry localhost: dial tcp 127.0.0.1:443: connect: connection refused', /did not answer/],
    ['something new', /^The versions of a\/b could not be read\.$/],
  ]) {
    const e = explain(said(end), 'a/b');
    assert.match(e.message, words, end);
    assert.doesNotMatch(e.message, /skopeo|level=|key@/);
    assert.equal(e.status, 502);
  }
});

test('what is already in plain words stays as it is', () => {
  for (const e of [new Problem(503, 'No Proxmox server is connected.'), new Error('skopeo broke')]) assert.equal(explain(e, 'a/b'), e);
});
