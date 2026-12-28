import { ERROR_CATALOG, type ErrorCatalogCode } from "../../models/failures/error-catalog.js";
import type { JsonReadOptions } from "./transport.js";
import { DashboardClientError } from "./errors.js";

export const STARTUP_READ_DEADLINE_MS = 20_000;
export const SETTINGS_READ_DEADLINE_MS = 10_000;
export const CHATGPT_ACCOUNT_READ_DEADLINE_MS = 30_000;
export const PREFLIGHT_RERUN_DEADLINE_MS = 60_000;
export const CHATGPT_COMPLETION_READ_DEADLINE_MS = 310_000;
const BOUNDED_READ_ATTEMPTS = 3;
export const BOUNDED_READ_RETRY_MS = 250;
export const BOUNDED_READ_BUDGET_MS = BOUNDED_READ_ATTEMPTS * SETTINGS_READ_DEADLINE_MS + (BOUNDED_READ_ATTEMPTS - 1) * BOUNDED_READ_RETRY_MS;

export type BoundedRead = Readonly<{ code: ErrorCatalogCode; deadline: number; attempts: number; visibleOnly: boolean }>;

function readCode(route: string, account: boolean, retry: boolean): ErrorCatalogCode | undefined {
  if (account) return "CHATGPT_AUTH_UNAVAILABLE";
  if (route === "/api/v1/preflight") return "PREFLIGHT_READ_UNAVAILABLE";
  if (route === "/api/v1/settings/editable") return "SETTINGS_INITIAL_READ_UNAVAILABLE";
  return route.startsWith("/api/v1/workbooks") || route === "/api/v1/explorer" || route.startsWith("/api/v1/reports/activity") || retry
    ? "DASHBOARD_READ_FAILED" : undefined;
}

function readDeadline(accountStatus: boolean, accountCompletion: boolean): number {
  if (accountCompletion) return CHATGPT_COMPLETION_READ_DEADLINE_MS;
  return accountStatus ? CHATGPT_ACCOUNT_READ_DEADLINE_MS : SETTINGS_READ_DEADLINE_MS;
}

function canReadBounded(init: RequestInit | undefined, allowPost: boolean): boolean {
  const method = init?.method?.toUpperCase() ?? "GET";
  return method === "GET" || allowPost && method === "POST";
}

export function boundedRead(path: string, init: RequestInit | undefined, { retry = false, visibleOnly = false }: JsonReadOptions = {}): BoundedRead | undefined {
  if (!canReadBounded(init, retry || path === "/api/v1/reports/activity/population/selected")) return undefined;
  const route = path.split("?")[0] ?? "";
  const accountStatus = route === "/api/v1/settings/chatgpt-account";
  const accountCompletion = /^\/api\/v1\/settings\/chatgpt-account\/sign-in\/[^/]+$/u.test(route);
  const code = readCode(route, accountStatus || accountCompletion, retry);
  if (code === undefined || accountCompletion && init?.signal !== undefined) return undefined;
  const retried = retry || route === "/api/v1/preflight" || route.startsWith("/api/v1/workbooks");
  return { code, visibleOnly, deadline: readDeadline(accountStatus, accountCompletion), attempts: retried ? BOUNDED_READ_ATTEMPTS : 1 };
}

const expiredReads = new WeakSet<Error>();
export const readDeadlineExpired = (error: unknown): boolean => error instanceof Error && expiredReads.has(error);

export function readWithDeadline<Value>(read: (signal: AbortSignal) => Promise<Value>, code: ErrorCatalogCode | "READBACK_DEADLINE", milliseconds = SETTINGS_READ_DEADLINE_MS, signal?: AbortSignal): Promise<Value> {
  const controller = new AbortController();
  return new Promise<Value>((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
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
    const timer = setTimeout(() => {
      const expired = code === "READBACK_DEADLINE" ? new Error(code)
        : new DashboardClientError({ kind: "network", code, message: ERROR_CATALOG[code].text });
      expiredReads.add(expired);
      controller.abort(expired);
      finish(() => reject(expired));
    }, milliseconds);
    if (signal?.aborted) { cancel(); return; }
    signal?.addEventListener("abort", cancel, { once: true });
    try { void read(controller.signal).then(value => finish(() => resolve(value)), (error: unknown) => fail(error)); }
    catch (error) { fail(error); }
  });
}
