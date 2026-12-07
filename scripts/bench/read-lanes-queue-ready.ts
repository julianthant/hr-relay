export type G4QueueTarget = Readonly<{ day: string; readySelector: string; timeout: number }>;

export function armG4QueueClick(node: Element, { day, readySelector, timeout }: G4QueueTarget): void {
  Reflect.deleteProperty(window, "relayG4Click");
  const started = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<number>();
  Reflect.set(window, "relayG4WorkStart", started.promise);
  Reflect.set(window, "relayG4ReadyFrame", ready.promise);
  const pointerDeadline = setTimeout(() => { started.reject(new Error("read-lanes-g4-pointerup-timeout")); }, timeout);
  void started.promise.catch(() => undefined);
  void ready.promise.catch(() => undefined);
  node.addEventListener("pointerup", () => {
    clearTimeout(pointerDeadline);
    Reflect.set(window, "relayG4Click", performance.timeOrigin + performance.now());
    const originalFetch = window.fetch;
    let streamReady = false;
    let frameId: number;
    const probe = {
      fetch(this: void, input: RequestInfo | URL, init?: RequestInit) {
        const response = originalFetch.call(window, input, init);
        const url = new URL(input instanceof Request ? input.url : input, location.href);
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        if (url.origin === location.origin && url.pathname === "/events/v1" &&
            url.searchParams.get("topics")?.split(",")[0] === "dashboard-day:" + day && headers.get("accept") === "text/event-stream") {
          void response.then(reply => { streamReady ||= reply.ok; }, () => undefined);
        }
        return response;
      },
      finish() {
        clearTimeout(readyDeadline);
        cancelAnimationFrame(frameId);
        if (window.fetch === probe.fetch) window.fetch = originalFetch;
      },
      watchFrame(this: void) {
        const target = new URLSearchParams(location.search).get("day") === day;
        const row = streamReady && target ? document.querySelector(readySelector) : null;
        const box = row?.getBoundingClientRect();
        if (row !== null && box !== undefined && box.width > 0 && box.height > 0 && getComputedStyle(row).visibility === "visible") {
          ready.resolve(performance.timeOrigin + performance.now());
          probe.finish();
        } else frameId = requestAnimationFrame(probe.watchFrame);
      },
    };
    const readyDeadline = setTimeout(() => {
      probe.finish();
      ready.reject(new Error("read-lanes-g4-queue-ready-timeout"));
    }, timeout);
    window.fetch = probe.fetch;
    frameId = requestAnimationFrame(probe.watchFrame);
    started.resolve();
  }, { once: true });
}

export async function readG4QueueClick() {
  const start: unknown = Reflect.get(window, "relayG4Click");
  if (typeof start !== "number") throw new Error("read-lanes-g4-click-missing");
  const ready: unknown = Reflect.get(window, "relayG4ReadyFrame");
  if (!(ready instanceof Promise)) throw new Error("read-lanes-g4-ready-frame-missing");
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  const driverObservedAt = performance.timeOrigin + performance.now();
  const end: unknown = await ready;
  if (typeof end !== "number") throw new Error("read-lanes-g4-ready-frame-invalid");
  return { start, end, driverObservedAt };
}
