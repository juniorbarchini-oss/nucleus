// Clipboard helper that works on both HTTPS (navigator.clipboard) and plain HTTP LAN origins
// where navigator.clipboard is undefined.

export const COPY_FAILED_MSG = 'Could not copy automatically. Select the text and copy manually.';

export async function copyText(text, { nav = typeof navigator !== 'undefined' ? navigator : null, doc = typeof document !== 'undefined' ? document : null } = {}) {
  const value = String(text ?? '');
  if (typeof nav?.clipboard?.writeText === 'function') {
    try {
      await nav.clipboard.writeText(value);
      return true;
    } catch {
      // Fall through to execCommand fallback.
    }
  }

  if (!doc?.createElement || !doc?.body || typeof doc?.execCommand !== 'function') {
    return false;
  }

  const prevFocus = doc.activeElement && typeof doc.activeElement.focus === 'function' ? doc.activeElement : null;
  const selection = typeof doc.getSelection === 'function' ? doc.getSelection() : null;
  const savedRanges = [];
  if (selection && typeof selection.rangeCount === 'number' && typeof selection.getRangeAt === 'function') {
    for (let i = 0; i < selection.rangeCount; i += 1) {
      savedRanges.push(selection.getRangeAt(i));
    }
  }

  // Mount inside an open modal when active so focus traps and top-layer dialogs do not block selection.
  const host = prevFocus?.closest?.('.modal-card, [role="dialog"]') || doc.body;
  const ta = doc.createElement('textarea');
  ta.value = value;
  ta.setAttribute('readonly', '');
  ta.setAttribute('aria-hidden', 'true');
  ta.tabIndex = -1;
  Object.assign(ta.style, {
    position: 'fixed',
    top: '0',
    left: '0',
    width: '1px',
    height: '1px',
    padding: '0',
    border: '0',
    outline: 'none',
    opacity: '0',
    pointerEvents: 'none',
    fontSize: '16px',
  });

  let ok = false;
  try {
    host.appendChild(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    if (typeof ta.setSelectionRange === 'function') {
      ta.setSelectionRange(0, value.length);
    }
    ok = Boolean(doc.execCommand('copy'));
  } catch {
    ok = false;
  } finally {
    if (typeof ta.remove === 'function') ta.remove();
    else if (ta.parentNode) ta.parentNode.removeChild(ta);
    if (selection && typeof selection.removeAllRanges === 'function' && typeof selection.addRange === 'function') {
      try {
        selection.removeAllRanges();
        for (const r of savedRanges) selection.addRange(r);
      } catch {
        // Ignore selection restore errors.
      }
    }
    if (prevFocus && prevFocus.isConnected !== false) {
      try {
        prevFocus.focus({ preventScroll: true });
      } catch {
        // Ignore focus restore errors.
      }
    }
  }
  return ok;
}
