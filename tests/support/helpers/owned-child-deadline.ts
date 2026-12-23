export async function beforeDeadline(
  deadline: number,
  expired: Error,
  controller: AbortController,
  run: (assertActive: () => void) => Promise<void> | void,
) {
  const wake = Promise.withResolvers<void>();
  let timer: NodeJS.Timeout | undefined;
  function schedule() {
    const remaining = deadline - performance.now();
    if (remaining <= 0) wake.resolve();
    else timer = setTimeout(schedule, Math.ceil(remaining));
  }
  function assertActive() {
    if (performance.now() >= deadline) controller.abort(expired);
    controller.signal.throwIfAborted();
  }
  try {
    schedule();
    assertActive();
    await Promise.race([wake.promise, run(assertActive)]);
  } catch (error) {
    assertActive();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  assertActive();
}
