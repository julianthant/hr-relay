import type { DashboardTransport, SseMessage, StreamHandle } from "../transport.js";

const BOOTSTRAP_PATH = "/api/v1/bootstrap";
export const UNCLAIMED_PRESTART_MS = 20_000;

export const dayStreamPath = (day: string): string => `/events/v1?topics=dashboard-day:${day}`;

interface Prestart {
  readonly path: string;
  readonly claim: (onMessage: (message: SseMessage) => void) => StreamHandle;
  readonly discard: () => void;
}

function openPrestart(transport: DashboardTransport, path: string, unclaimed: () => void): Prestart {
  const held: SseMessage[] = [];
  let sink: ((message: SseMessage) => void) | undefined;
  const handle = transport.openStream(path, { onMessage: message => { if (sink === undefined) held.push(message); else sink(message); } });
  handle.done.catch(() => undefined);
  const timer = setTimeout(unclaimed, UNCLAIMED_PRESTART_MS);
  return {
    path,
    claim: onMessage => {
      clearTimeout(timer);
      queueMicrotask(() => { for (const message of held.splice(0)) onMessage(message); sink = onMessage; });
      return handle;
    },
    discard: () => { clearTimeout(timer); held.length = 0; handle.close(); },
  };
}

export function withDayStreamPrestart(transport: DashboardTransport, predictDay: (() => string | undefined) | undefined): DashboardTransport {
  if (predictDay === undefined) return transport;
  let started = false;
  let pending: Prestart | undefined;
  const drop = (): void => { pending?.discard(); pending = undefined; };
  const start = (): void => {
    started = true;
    const day = predictDay();
    if (day === undefined) return;
    const prestart = openPrestart(transport, dayStreamPath(day), () => { if (pending === prestart) drop(); });
    pending = prestart;
  };
  return Object.freeze({
    ...transport,
    requestJson: (path, init, options) => {
      if (!started && path === BOOTSTRAP_PATH) start();
      return transport.requestJson(path, init, options);
    },
    openStream: (path, options) => {
      const prestart = pending;
      if (prestart !== undefined && prestart.path === path && options.lastEventId === undefined && options.lastProjectionGeneration === undefined) {
        pending = undefined;
        return prestart.claim(options.onMessage);
      }
      drop();
      return transport.openStream(path, options);
    },
  } satisfies DashboardTransport);
}
