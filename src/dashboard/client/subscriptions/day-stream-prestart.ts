import { DEFER_MONTH_COUNTS_QUERY } from "./month-counts.js";
import type { DashboardTransport, SseMessage, StreamHandle } from "../transport.js";

const BOOTSTRAP_PATH = "/api/v1/bootstrap";

export const dayStreamPath = (day: string): string => `/events/v1?topics=dashboard-day:${day}${DEFER_MONTH_COUNTS_QUERY}`;

interface Prestart {
  readonly path: string;
  readonly handle: StreamHandle;
  readonly claim: (onMessage: (message: SseMessage) => void) => StreamHandle;
}

function openPrestart(transport: DashboardTransport, path: string): Prestart {
  const held: SseMessage[] = [];
  let sink: ((message: SseMessage) => void) | undefined;
  const handle = transport.openStream(path, { onMessage: message => { if (sink === undefined) held.push(message); else sink(message); } });
  return {
    path,
    handle,
    claim: onMessage => {
      queueMicrotask(() => { for (const message of held.splice(0)) onMessage(message); sink = onMessage; });
      return handle;
    },
  };
}

export function withDayStreamPrestart(transport: DashboardTransport, predictDay: (() => string | undefined) | undefined): DashboardTransport {
  if (predictDay === undefined) return transport;
  let started = false;
  type Pending = Prestart & { detachAbort(): void };
  let pending: Pending | undefined;
  const drop = (prestart: Pending | undefined): void => {
    if (prestart === undefined || pending !== prestart) return;
    pending = undefined;
    prestart.detachAbort();
    prestart.handle.close();
  };
  const start = (bootstrap: Promise<unknown>, signal?: AbortSignal | null): void => {
    started = true;
    const day = predictDay();
    if (day === undefined || signal?.aborted === true) return;
    const discard = () => drop(prestart);
    const prestart: Pending = {
      ...openPrestart(transport, dayStreamPath(day)),
      detachAbort: () => signal?.removeEventListener("abort", discard),
    };
    pending = prestart;
    signal?.addEventListener("abort", discard, { once: true });
    void prestart.handle.done.then(discard, discard);
    void bootstrap.catch(discard);
  };
  return Object.freeze({
    ...transport,
    requestJson: (path, init, options) => {
      const read = transport.requestJson(path, init, options);
      if (path === BOOTSTRAP_PATH) {
        if (started) drop(pending);
        else start(read, init?.signal);
      }
      return read;
    },
    openStream: (path, options) => {
      const prestart = pending;
      if (prestart !== undefined && prestart.path === path && options.lastEventId === undefined && options.lastProjectionGeneration === undefined) {
        pending = undefined;
        prestart.detachAbort();
        return prestart.claim(options.onMessage);
      }
      drop(prestart);
      return transport.openStream(path, options);
    },
  } satisfies DashboardTransport);
}
