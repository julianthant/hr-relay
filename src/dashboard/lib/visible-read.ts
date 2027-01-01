function waitForVisibilityChange(signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const changed = () => {
      document.removeEventListener("visibilitychange", changed);
      signal.removeEventListener("abort", changed);
      resolve();
    };
    document.addEventListener("visibilitychange", changed, { once: true });
    signal.addEventListener("abort", changed, { once: true });
  });
}

export async function waitForVisibleOutcome(signal: AbortSignal): Promise<void> {
  while (!signal.aborted && document.visibilityState === "hidden") await waitForVisibilityChange(signal);
}

export async function waitForVisibleRead(signal: AbortSignal): Promise<void> {
  await waitForVisibleOutcome(signal);
  signal.throwIfAborted();
}

export function observeVisibleRead(read: (request: AbortController) => Promise<unknown> | undefined): () => void {
  let active: AbortController | undefined;
  const cancel = () => {
    const request = active;
    active = undefined;
    request?.abort();
  };
  const stop = () => {
    document.removeEventListener("visibilitychange", changed);
    cancel();
  };
  function changed() {
    if (document.visibilityState === "hidden") return cancel();
    if (active) return;
    const request = new AbortController();
    active = request;
    const pending = read(request);
    if (pending === undefined) return stop();
    void pending.finally(() => {
      if (active !== request) return;
      active = undefined;
      stop();
    });
  }
  document.addEventListener("visibilitychange", changed);
  changed();
  return stop;
}
