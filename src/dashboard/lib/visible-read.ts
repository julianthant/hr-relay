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
