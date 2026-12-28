import { STARTUP_READ_DEADLINE_MS } from "../read-deadline.js";
import { scheduleTimer } from "./day-stream-session.js";
import { DEFER_MONTH_COUNTS_QUERY } from "./month-counts.js";
import type { DashboardTransport, SseMessage, StreamHandle } from "../transport.js";

const BOOTSTRAP_PATH = "/api/v1/bootstrap";

export const dayStreamPath = (day: string): string => `/events/v1?topics=dashboard-day:${day}${DEFER_MONTH_COUNTS_QUERY}`;

interface Prestart {
  readonly path: string;
  readonly discard: () => void;
  readonly claim: (onMessage: (message: SseMessage) => void) => StreamHandle;
}

function openPrestart(transport: DashboardTransport, path: string, signal: AbortSignal | null | undefined, release: () => void): Prestart {
  const held: SseMessage[] = [];
  let sink = (message: SseMessage): void => { held.push(message); };
  const handle = transport.openStream(path, { onMessage: message => sink(message) });
  let pending = true;
  const detach = () => {
    pending = false;
    release();
    cancelExpiry();
    signal?.removeEventListener("abort", discard);
    globalThis.document?.removeEventListener("visibilitychange", hide);
  };
  function discard() {
    if (!pending) return;
    detach();
    held.length = 0;
    sink = () => undefined;
    handle.close();
  }
  function hide() {
    if (document.visibilityState === "hidden") discard();
  }
  const cancelExpiry = scheduleTimer(STARTUP_READ_DEADLINE_MS, discard);
  signal?.addEventListener("abort", discard, { once: true });
  globalThis.document?.addEventListener("visibilitychange", hide);
  void handle.done.then(discard, discard);
  return {
    path,
    discard,
    claim: onMessage => {
      detach();
      queueMicrotask(() => {
        for (const message of held.splice(0)) onMessage(message);
        sink = onMessage;
      });
      return handle;
    },
  };
}

export function withDayStreamPrestart(transport: DashboardTransport, predictDay: (() => string | undefined) | undefined): DashboardTransport {
  if (predictDay === undefined) return transport;
  let started = false;
  let pending: Prestart | undefined;
  const start = (bootstrap: Promise<unknown>, signal?: AbortSignal | null): void => {
    started = true;
    if (signal?.aborted || globalThis.document?.visibilityState === "hidden") return;
    const day = predictDay();
    if (day === undefined) return;
    pending = openPrestart(transport, dayStreamPath(day), signal, () => { pending = undefined; });
    void bootstrap.catch(pending.discard);
  };
  return Object.freeze({
    ...transport,
    requestJson: (path, init, options) => {
      const read = transport.requestJson(path, init, options);
      if (path === BOOTSTRAP_PATH) {
        if (started) pending?.discard();
        else start(read, init?.signal);
      }
      return read;
    },
    openStream: (path, options) => {
      const prestart = pending;
      if (prestart !== undefined && prestart.path === path && options.lastEventId === undefined && options.lastProjectionGeneration === undefined) {
        return prestart.claim(options.onMessage);
      }
      prestart?.discard();
      return transport.openStream(path, options);
    },
  } satisfies DashboardTransport);
}
