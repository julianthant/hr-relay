import { createContext, useContext, useSyncExternalStore } from "react";
import { systemClock } from "../../rules/time/clock.js";

const SERVED_CLOCK_TICK_MS = 1000;
const CLOCK_GAP_MS = 5000;

export function deriveServedNow(servedInstant: string, sinceReceiptMs: number): string {
  const servedMs = Date.parse(servedInstant);
  if (Number.isNaN(servedMs)) {
    throw new Error(`deriveServedNow: not an ISO instant: ${servedInstant}`);
  }
  if (!Number.isFinite(sinceReceiptMs) || sinceReceiptMs < 0) {
    throw new Error(
      `deriveServedNow: ${String(sinceReceiptMs)}ms since receipt is not a monotonic interval; `
      + "a monotonic clock may not run backwards, so this names a substituted clock, not a slow one",
    );
  }
  return new Date(servedMs + sinceReceiptMs).toISOString();
}

export interface ServedClock {
  readonly now: () => string;
  readonly current: () => string;
  readonly onGap?: (listener: () => void) => () => void;
  readonly subscribe: (listener: () => void) => () => void;
}

function clockOrigins() {
  return { monotonic: systemClock.monotonicMs(), wall: systemClock.nowMs() };
}

function servedReading(servedInstant: string, origins = clockOrigins()) {
  const elapsed = () => systemClock.monotonicMs() - origins.monotonic;
  let lastDrift = 0;
  return {
    now: () => deriveServedNow(servedInstant, elapsed()),
    drifted(gaps: Set<() => void>) {
      const drift = systemClock.nowMs() - origins.wall - elapsed();
      if (Math.abs(drift - lastDrift) >= CLOCK_GAP_MS) {
        for (const listener of gaps) listener();
      }
      lastDrift = drift;
      return Math.abs(drift) >= CLOCK_GAP_MS;
    },
  };
}

function runTicks(tickMs: number, advance: () => void, returned: () => void): () => void {
  let handle: ReturnType<typeof setInterval> | undefined;
  const restart = () => {
    clearInterval(handle);
    if (document.visibilityState !== "hidden") handle = setInterval(advance, tickMs);
  };
  const visibilityChanged = () => {
    restart();
    if (document.visibilityState === "visible") returned();
  };
  restart();
  document.addEventListener("visibilitychange", visibilityChanged);
  window.addEventListener("focus", returned);
  return () => {
    clearInterval(handle);
    document.removeEventListener("visibilitychange", visibilityChanged);
    window.removeEventListener("focus", returned);
  };
}

export function createServedClock(servedInstant: string, tickMs: number = SERVED_CLOCK_TICK_MS, readInstant?: () => Promise<string>): ServedClock {
  let reading = servedReading(servedInstant);
  let rereading: "idle" | "pending" | "failed" = "idle";
  const now = (): string => reading.now();
  let current = now();
  const listeners = new Set<() => void>();
  const gaps = new Set<() => void>();
  let stop: (() => void) | undefined;
  const advance = (): void => {
    if (document.visibilityState === "hidden") return;
    current = now();
    for (const listener of listeners) listener();
    if (!reading.drifted(gaps) || readInstant === undefined || rereading !== "idle") return;
    rereading = "pending";
    const origins = clockOrigins();
    void readInstant().then(instant => {
      reading = servedReading(instant, origins);
      rereading = "idle";
      if (stop !== undefined) advance();
    }, () => { rereading = "failed"; });
  };
  const returned = (): void => {
    if (rereading === "failed") rereading = "idle";
    advance();
  };
  return {
    now,
    current: () => current,
    onGap: listener => {
      gaps.add(listener);
      return () => { gaps.delete(listener); };
    },
    subscribe: (listener) => {
      listeners.add(listener);
      if (stop === undefined) {
        current = now();
        stop = runTicks(tickMs, advance, returned);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          stop?.();
          stop = undefined;
        }
      };
    },
  };
}

export const ServedClockContext = createContext<ServedClock | undefined>(undefined);

const NO_TICKS = (): (() => void) => () => {};

export function useClockView<T extends string | number | boolean | undefined>(clock: ServedClock | undefined, frozenIso: string, view: (nowIso: string) => T): T {
  const snapshot = (): T => view(clock?.current() ?? frozenIso);
  return useSyncExternalStore(clock?.subscribe ?? NO_TICKS, snapshot, snapshot);
}

export function useServedView<T extends string | number | boolean | undefined>(frozenIso: string, view: (nowIso: string) => T): T {
  return useClockView(useContext(ServedClockContext), frozenIso, view);
}
