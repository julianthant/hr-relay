export function createParentLoginMutex() {
  const waiters = new Set<() => void>();
  let held = false;

  function release(): void {
    const next = waiters.values().next().value;
    if (next === undefined) held = false;
    else next();
  }

  return async (signal: AbortSignal): Promise<() => void> => {
    signal.throwIfAborted();
    if (held) {
      const turn = Promise.withResolvers<void>();
      const grant = () => { waiters.delete(grant); turn.resolve(); };
      const abort = () => { waiters.delete(grant); turn.reject(signal.reason); };
      waiters.add(grant);
      signal.addEventListener("abort", abort, { once: true });
      try { await turn.promise; } finally { signal.removeEventListener("abort", abort); }
      if (signal.aborted) { release(); signal.throwIfAborted(); }
    } else {
      held = true;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
    };
  };
}
