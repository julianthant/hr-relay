import { ERROR_CATALOG, type ErrorCatalogCode } from "../../models/failures/error-catalog.js";
import { DashboardClientError } from "./errors.js";

export const SETTINGS_READ_DEADLINE_MS = 10_000;
export const CHATGPT_ACCOUNT_READ_DEADLINE_MS = 30_000;
export const PREFLIGHT_RERUN_DEADLINE_MS = 60_000;
export const CHATGPT_COMPLETION_READ_DEADLINE_MS = 310_000;
export const BOUNDED_READ_ATTEMPTS = 3;
const BOUNDED_READ_RETRY_MS = 250;
export const BOUNDED_READ_BUDGET_MS = BOUNDED_READ_ATTEMPTS * SETTINGS_READ_DEADLINE_MS + (BOUNDED_READ_ATTEMPTS - 1) * BOUNDED_READ_RETRY_MS;

const expiredReads = new WeakSet<Error>();
export const readDeadlineExpired = (error: unknown): boolean => error instanceof Error && expiredReads.has(error);

function readTimer(milliseconds: number, onExpiry: () => void, signal: AbortSignal | null | undefined, onAbort: () => void): () => void {
  const timer = setTimeout(onExpiry, milliseconds);
  signal?.addEventListener("abort", onAbort, { once: true });
  return () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  };
}

export function waitBeforeReadRetry(signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const finish = (): void => {
      dispose();
      resolve();
    };
    const dispose = readTimer(BOUNDED_READ_RETRY_MS, finish, signal, finish);
  });
}

export function readWithDeadline<Value>(read: (signal: AbortSignal) => Promise<Value>, code: ErrorCatalogCode | "READBACK_DEADLINE", milliseconds = SETTINGS_READ_DEADLINE_MS, signal?: AbortSignal): Promise<Value> {
  const controller = new AbortController();
  return new Promise<Value>((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      dispose();
      settle();
    };
    const fail = (reason: unknown): void => {
      const error = reason instanceof Error ? reason : code === "READBACK_DEADLINE"
        ? new Error("Dashboard read failed", { cause: reason })
        : new DashboardClientError({ kind: "network", code, message: ERROR_CATALOG[code].text, cause: reason });
      finish(() => reject(error));
    };
    const cancel = (): void => {
      controller.abort(signal?.reason);
      fail(signal?.reason ?? new DOMException("Read cancelled", "AbortError"));
    };
    const dispose = readTimer(milliseconds, () => {
      const expired = code === "READBACK_DEADLINE" ? new Error(code)
        : new DashboardClientError({ kind: "network", code, message: ERROR_CATALOG[code].text });
      expiredReads.add(expired);
      controller.abort(expired);
      finish(() => reject(expired));
    }, signal, cancel);
    if (signal?.aborted) { cancel(); return; }
    try { void read(controller.signal).then(value => finish(() => resolve(value)), (error: unknown) => fail(error)); }
    catch (error) { fail(error); }
  });
}
