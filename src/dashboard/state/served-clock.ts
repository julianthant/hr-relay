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
  readonly subscribe: (listener: () => void) => () => void;
}

function clockOrigins() {
  return { monotonic: systemClock.monotonicMs(), wall: systemClock.nowMs() };
}

function servedReading(servedInstant: string, origins = clockOrigins()) {
  const elapsed = () => systemClock.monotonicMs() - origins.monotonic;
  return {
    now: () => deriveServedNow(servedInstant, elapsed()),
    drifted: () => Math.abs(systemClock.nowMs() - origins.wall - elapsed()) >= CLOCK_GAP_MS,
  };
}

export const dashboardVisible = () => document.visibilityState === "visible";

export function subscribeDashboardVisibility(listener: () => void) {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

export function visibleInterval(tickMs: number, advance: () => void, onReturn?: () => void): () => void {
  const start = () => dashboardVisible() ? setInterval(advance, tickMs) : undefined;
  let handle = start();
  const returned = () => {
    if (dashboardVisible()) (onReturn ?? advance)();
  };
  const visibilityChanged = () => {
    clearInterval(handle);
    handle = start();
    returned();
  };
  const unsubscribe = subscribeDashboardVisibility(visibilityChanged);
  if (onReturn) window.addEventListener("focus", returned);
  return () => {
    clearInterval(handle);
    unsubscribe();
    if (onReturn) window.removeEventListener("focus", returned);
  };
}

export function createServedClock(servedInstant: string, tickMs: number = SERVED_CLOCK_TICK_MS, readInstant?: () => Promise<string>) {
  let reading = servedReading(servedInstant);
  let rereading: "idle" | "pending" | "stale" | "failed" = "idle";
  const now = (): string => reading.now();
  let current = now(), calendarInstant = current;
  const listeners = new Set<() => void>();
  let stop: (() => void) | undefined;
  const notify = () => {
    current = now();
    if (rereading === "idle") calendarInstant = current;
    for (const listener of listeners) listener();
  };
  const refresh = (retry: boolean): void => {
    if (readInstant === undefined || stop === undefined || !dashboardVisible() || rereading === "pending") return;
    if ((rereading === "failed" && !retry) || (rereading === "idle" && !reading.drifted())) return;
    rereading = "pending";
    const origins = clockOrigins();
    void readInstant().then(instant => {
      const confirmed = servedReading(instant, origins);
      rereading = confirmed.drifted() ? "stale" : "idle";
      if (rereading === "idle") reading = confirmed;
      if (stop !== undefined && dashboardVisible()) advance();
    }, () => {
      rereading = "failed";
      if (stop !== undefined && dashboardVisible()) notify();
    });
  };
  const advance = (retry = false) => { refresh(retry); notify(); };
  const returned = () => advance(true);
  return {
    now,
    current: () => current,
    calendarInstant: () => calendarInstant,
    checking: () => rereading === "stale" ? "pending" as const : rereading,
    retry: () => { if (rereading === "failed" && stop !== undefined && dashboardVisible()) returned(); },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      if (stop === undefined) {
        current = now();
        stop = visibleInterval(tickMs, () => advance(), returned);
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
