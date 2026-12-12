import type { JSHandle, Page } from "@playwright/test";

export const SKELETON_READ_HOLD_MS = 2_500;

type Read = { pathname: string; query?: Record<string, string> } | { day: string } | { run: string } | { fileName: string };

type HeldRead = {
  timing: { requestedAt?: number; withheldAt?: number; windowStartedAt?: number; releasedAt?: number };
  startWindow(): void;
};

declare global {
  interface Window { relayColdSettingsHold?: HeldRead }
}

const EDITABLE_SETTINGS = "/api/v1/settings/editable";

type StreamRead = { day: string } | { run: string };
type StreamGate = { read: HeldRead; hold: () => Promise<void> };

export async function holdDashboardSkeletonRead(page: Page, target: Read): Promise<JSHandle<HeldRead>> {
  const gate = await page.evaluateHandle(installReadHold, { target, delayMs: SKELETON_READ_HOLD_MS });
  try {
    if ("pathname" in target || "fileName" in target) return await gate.evaluateHandle(state => state.read);
    return await page.evaluateHandle(installStreamHold, { gate, target });
  } finally {
    await gate.dispose();
  }
}

export async function openWithColdSettingsHold(page: Page, origin: string, open: () => Promise<void>) {
  await page.addInitScript(installReadHold, { target: { pathname: EDITABLE_SETTINGS }, delayMs: SKELETON_READ_HOLD_MS, coldOrigin: origin });
  await open();
  return page.evaluateHandle(() => {
    if (window.relayColdSettingsHold === undefined) throw new Error("Cold Settings hold was not installed before boot");
    return window.relayColdSettingsHold;
  });
}

type ReadInput = { target: Read; delayMs: number; coldOrigin?: string };

function installReadHold({ target, delayMs, coldOrigin }: ReadInput): StreamGate {
  const gate = Promise.withResolvers<void>();
  const read: HeldRead = { timing: {}, startWindow: () => gate.resolve() };
  const { timing } = read;
  let matched = false;
  let releaseRead: Promise<void> | undefined;
  const hold = async () => {
    timing.withheldAt = performance.now();
    await gate.promise;
    timing.windowStartedAt = performance.now();
    const until = timing.windowStartedAt + delayMs;
    while (performance.now() < until) await new Promise<void>(resolve => window.setTimeout(resolve, Math.ceil(until - performance.now())));
    timing.releasedAt = performance.now();
  };
  const state = { read, hold };
  if (coldOrigin === undefined) read.startWindow();
  else {
    if (location.origin !== coldOrigin || window !== window.top) return state;
    window.relayColdSettingsHold = read;
  }
  if ("day" in target || "run" in target) return state;
  if ("fileName" in target) {
    File.prototype.arrayBuffer = async function (this: File) {
      if (matched || this.name !== target.fileName) return Blob.prototype.arrayBuffer.call(this);
      matched = true;
      timing.requestedAt = performance.now();
      const bytes = await Blob.prototype.arrayBuffer.call(this);
      await hold();
      return bytes;
    };
    return state;
  }

  const fetchFromServer = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const matches = url.pathname === target.pathname
        && Object.entries(target.query ?? {}).every(([key, value]) => url.searchParams.get(key) === value);
    if (!matches || method !== "GET" || url.origin !== location.origin || (matched && coldOrigin === undefined)) {
      return fetchFromServer(input, init);
    }
    matched = true;
    timing.requestedAt ??= performance.now();
    const serverRead = fetchFromServer(input, init);
    releaseRead ??= serverRead.then(hold);
    const [response] = await Promise.all([serverRead, releaseRead]);
    return response;
  };
  return state;
}

function installStreamHold({ gate: { read, hold }, target }: { gate: StreamGate; target: StreamRead }): HeldRead {
  const { timing } = read;
  let matched = false;
  const carriesHeldRead = (event: string, held: { day: string } | { run: string }): boolean => {
    if ("day" in held) return /^data: \{"type":"snapshot"[,}]/mu.test(event);
    const data = event.split("\n").filter(line => line.startsWith("data: ")).map(line => line.slice(6)).join("\n");
    if (data === "") return false;
    const envelope = JSON.parse(data) as { rows?: readonly unknown[] };
    return Array.isArray(envelope.rows) && envelope.rows.length > 0;
  };
  const delayedStream = (response: Response) => {
    if (!response.ok || response.body === null || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
      throw new Error("Expected a seeded dashboard-day event stream");
    }
    let pending = "";
    const body = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream<string, string>({
      async transform(chunk, controller) {
        pending += chunk;
        let boundary = pending.indexOf("\n\n");
        while (boundary !== -1) {
          const event = pending.slice(0, boundary + 2);
          pending = pending.slice(boundary + 2);
          if (timing.withheldAt === undefined && carriesHeldRead(event, target)) await hold();
          controller.enqueue(event);
          boundary = pending.indexOf("\n\n");
        }
      },
    })).pipeThrough(new TextEncoderStream());
    return new Response(body, { headers: response.headers, status: response.status });
  };
  const fetchFromServer = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const topics = url.searchParams.get("topics") ?? "";
    const matches = url.pathname === "/events/v1" && ("day" in target
      ? topics === 'dashboard-day:' + target.day
      : topics.endsWith(',run:' + target.run));
    if (!matches || method !== "GET" || url.origin !== location.origin || matched) return fetchFromServer(input, init);
    matched = true;
    timing.requestedAt ??= performance.now();
    return delayedStream(await fetchFromServer(input, init));
  };
  return read;
}
