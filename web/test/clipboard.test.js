import test from 'node:test';
import assert from 'node:assert/strict';
import { copyText } from '../src/lib/clipboard.js';
import { COPY_FRESH_MS, decideRecoveryCopy } from '../src/lib/format.js';

function makeMockDoc({ execResult = true, activeInsideModal = false } = {}) {
  const events = [];
  const modalHost = {
    appended: [],
    appendChild(el) {
      this.appended.push(el);
      el.parentNode = this;
      events.push('append:modal');
    },
    removeChild(el) {
      el.parentNode = null;
      events.push('remove:modal');
    },
  };
  const body = {
    appended: [],
    appendChild(el) {
      this.appended.push(el);
      el.parentNode = this;
      events.push('append:body');
    },
    removeChild(el) {
      el.parentNode = null;
      events.push('remove:body');
    },
  };
  const activeElement = {
    isConnected: true,
    focus(opts) { events.push(['restoreFocus', opts]); },
    closest(sel) { return activeInsideModal && sel.includes('.modal-card') ? modalHost : null; },
  };
  const savedRange = { id: 'r1' };
  const selection = {
    rangeCount: 1,
    getRangeAt() { return savedRange; },
    removeAllRanges() { events.push('sel:clear'); },
    addRange(r) { events.push(['sel:add', r]); },
  };
  const doc = {
    body,
    activeElement,
    getSelection() { return selection; },
    createElement(tag) {
      assert.equal(tag, 'textarea');
      return {
        value: '',
        style: {},
        attrs: {},
        setAttribute(k, v) { this.attrs[k] = v; },
        focus(opts) { events.push(['ta:focus', opts]); },
        select() { events.push('ta:select'); },
        setSelectionRange(a, b) { events.push(['ta:range', a, b]); },
        remove() {
          if (this.parentNode) this.parentNode.removeChild(this);
        },
      };
    },
    execCommand(cmd) {
      events.push(['execCommand', cmd]);
      if (execResult instanceof Error) throw execResult;
      return execResult;
    },
  };
  return { doc, events, modalHost, body };
}

test('copyText uses navigator.clipboard when available', async () => {
  const written = [];
  const ok = await copyText('hello', {
    nav: { clipboard: { async writeText(v) { written.push(v); } } },
    doc: null,
  });
  assert.equal(ok, true);
  assert.deepEqual(written, ['hello']);
});

test('copyText falls back to execCommand when navigator.clipboard is undefined and restores focus', async () => {
  const { doc, events } = makeMockDoc({ execResult: true });
  const ok = await copyText('192.0.2.240', { nav: {}, doc });
  assert.equal(ok, true);
  assert.ok(events.includes('append:body'));
  assert.ok(events.includes('remove:body'));
  assert.deepEqual(events.find((e) => Array.isArray(e) && e[0] === 'execCommand'), ['execCommand', 'copy']);
  assert.deepEqual(events.find((e) => Array.isArray(e) && e[0] === 'restoreFocus'), ['restoreFocus', { preventScroll: true }]);
  assert.deepEqual(events.find((e) => Array.isArray(e) && e[0] === 'sel:add'), ['sel:add', { id: 'r1' }]);
});

test('copyText mounts fallback textarea inside active modal when inside a focus trap', async () => {
  const { doc, events } = makeMockDoc({ execResult: true, activeInsideModal: true });
  const ok = await copyText('inside-modal', { nav: { clipboard: { async writeText() { throw new Error('denied'); } } }, doc });
  assert.equal(ok, true);
  assert.ok(events.includes('append:modal'));
  assert.ok(events.includes('remove:modal'));
});

test('copyText returns false when execCommand fails or throws', async () => {
  assert.equal(await copyText('x', { nav: {}, doc: makeMockDoc({ execResult: false }).doc }), false);
  assert.equal(await copyText('x', { nav: {}, doc: makeMockDoc({ execResult: new Error('blocked') }).doc }), false);
  assert.equal(await copyText('x', { nav: {}, doc: null }), false);
});

test('decideRecoveryCopy copies only on fresh unresolved needs-attention reads', () => {
  const op = { outcome: 'needs-attention', resolved: false };
  const now = 20000;

  assert.equal(decideRecoveryCopy({ op, lastVerifiedAt: now - 1000, now, hasCommands: true }), 'copy');
  assert.equal(decideRecoveryCopy({ op, lastVerifiedAt: now - (COPY_FRESH_MS - 1), now, hasCommands: true }), 'copy');

  // Stale, missing, or future timestamps must verify instead of copying.
  assert.equal(decideRecoveryCopy({ op, lastVerifiedAt: now - COPY_FRESH_MS, now, hasCommands: true }), 'verify');
  assert.equal(decideRecoveryCopy({ op, lastVerifiedAt: now - 15000, now, hasCommands: true }), 'verify');
  assert.equal(decideRecoveryCopy({ op, lastVerifiedAt: null, now, hasCommands: true }), 'verify');
  assert.equal(decideRecoveryCopy({ op, lastVerifiedAt: now + 1, now, hasCommands: true }), 'verify');

  // Resolved or non-needs-attention operations never copy.
  assert.equal(decideRecoveryCopy({ op: { outcome: 'needs-attention', resolved: true }, lastVerifiedAt: now, now, hasCommands: true }), 'resolved');
  assert.equal(decideRecoveryCopy({ op: { outcome: 'updated', resolved: false }, lastVerifiedAt: now, now, hasCommands: true }), 'resolved');
  assert.equal(decideRecoveryCopy({ op: null, lastVerifiedAt: now, now, hasCommands: true }), 'resolved');

  // Missing commands never copy.
  assert.equal(decideRecoveryCopy({ op, lastVerifiedAt: now, now, hasCommands: false }), 'no-commands');
});
