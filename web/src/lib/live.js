// Synchronous pub/sub emitter for SSE events so burst updates on reconnect
// are never collapsed or dropped by React state batching.

export function createLiveBus() {
  const listeners = new Set();
  return {
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit(type, data) {
      for (const fn of listeners) {
        try {
          fn(type, data);
        } catch {}
      }
    },
  };
}
