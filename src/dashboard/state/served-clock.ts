import { createContext, useContext, useSyncExternalStore } from "react";
import { systemClock } from "../../rules/time/clock.js";

const SERVED_CLOCK_TICK_MS = 1000;
const HIDDEN_CLOCK_TICK_MS = 60_000;
const SLEEP_GAP_MS = 5000;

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
  readonly subscribe: (listener: () => void) => () => void;
}

function servedReading(servedInstant: string) {
  const origin = systemClock.monotonicMs();
  const wallOrigin = systemClock.nowMs();
  const elapsed = () => systemClock.monotonicMs() - origin;
  return {
    now: () => deriveServedNow(servedInstant, elapsed()),
    slept: () => systemClock.nowMs() - wallOrigin - elapsed() >= SLEEP_GAP_MS,
  };
}

export function createServedClock(servedInstant: string, tickMs: number = SERVED_CLOCK_TICK_MS, readInstant?: () => Promise<string>): ServedClock {
  let reading = servedReading(servedInstant);
  let rereading: "idle" | "pending" | "failed" = "idle";
  const now = (): string => reading.now();
  let current = now();
  const listeners = new Set<() => void>();
  let stop: (() => void) | undefined;
  const advance = (): void => {
    current = now();
    for (const listener of listeners) listener();
    if (readInstant === undefined || rereading !== "idle" || !reading.slept()) return;
    rereading = "pending";
    void readInstant().then(instant => {
      reading = servedReading(instant);
      rereading = "idle";
      if (stop !== undefined) advance();
    }, () => { rereading = "failed"; });
  };
  return {
    now,
    current: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      if (stop === undefined) {
        current = now();
        let handle: ReturnType<typeof setInterval> | undefined;
        const restart = () => {
          clearInterval(handle);
          handle = setInterval(advance, document.visibilityState === "hidden" ? Math.max(tickMs, HIDDEN_CLOCK_TICK_MS) : tickMs);
        };
        const visibilityChanged = () => {
          restart();
          if (document.visibilityState === "visible" && rereading === "failed") rereading = "idle";
          advance();
        };
        restart();
        document.addEventListener("visibilitychange", visibilityChanged);
        stop = () => {
          clearInterval(handle);
          document.removeEventListener("visibilitychange", visibilityChanged);
        };
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) { stop?.(); stop = undefined; }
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
