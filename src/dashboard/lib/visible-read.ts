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

export async function waitForVisibleRead(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  while (document.visibilityState === "hidden") {
    await waitForVisibilityChange(signal);
    signal.throwIfAborted();
  }
}
