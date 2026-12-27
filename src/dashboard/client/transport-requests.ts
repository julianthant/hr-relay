import { PROFILE_UNREPORTED_REFUSALS, PublicProfileStateSchema } from "../../models/profiles/public-profile.js";
import { debugFailureOutcomes, diagnosticRequestRoute } from "../../models/events/debug-report.js";
import { DashboardClientError, WIRE_ERROR_BODY, httpError, networkError, dashboardRequestCancelled, markDashboardErrorReported, markDashboardRequestCancelled } from "./errors.js";
import { BOUNDED_READ_RETRY_MS, boundedRead, type BoundedRead, readDeadlineExpired, readWithDeadline } from "./read-deadline.js";
import type { BinaryResponse, DashboardTransportInput, FetchLike, JsonReadOptions, JsonResponse } from "./transport.js";

export interface TransportContext {
  readonly input: DashboardTransportInput;
  readonly baseUrl: string;
  readonly baseOrigin: string;
  readonly fetchImpl: FetchLike;
}

type FailureReport = Readonly<{ path: string; body: unknown; status?: number; method?: string | undefined; reason?: string }>;

const XLSX_ACCEPT = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const unansweredReason = (error: unknown): string => readDeadlineExpired(error) ? "read-deadline"
  : error instanceof DashboardClientError && error.kind === "http" ? "response-json-invalid" : "network-failed";

function unreportedRefusal(body: unknown): boolean {
  const state = PublicProfileStateSchema.safeParse(body).data;
  return state?.state === "refused" && PROFILE_UNREPORTED_REFUSALS.has(state.code);
}

export function observeProfileSession(path: string, status: number, body: unknown, notify: (() => void) | undefined): void {
  if (status !== 401 || /^\/api\/v1\/profile\//u.test(path) || path === "/api/v1/debug/errors") return;
  const parsed = PublicProfileStateSchema.safeParse(body);
  if (parsed.success && parsed.data.state === "refused" && parsed.data.code === "PROFILE_SESSION_STALE") notify?.();
}

const isMutation = (init?: RequestInit): boolean =>
  init?.method !== undefined && init.method.toUpperCase() !== "GET" && init.method.toUpperCase() !== "HEAD";

const isTypedCommandResultStatus = (path: string, status: number): boolean =>
  (path === "/api/v1/commands" && (status === 409 || status === 422))
  || (path === "/api/v1/commands/bulk" && status === 422);

function requestInit(context: TransportContext, accept: string, init: RequestInit | undefined): RequestInit {
  return {
    ...init,
    headers: {
      accept,
      ...(init?.body === undefined ? {} : { "content-type": "application/json" }),
      ...(isMutation(init) ? { origin: context.baseOrigin } : {}),
      ...init?.headers,
    },
  };
}
const requestCancelled = (signal: AbortSignal | null | undefined, cause: unknown): boolean =>
  signal?.aborted === true && (Object.is(cause, signal.reason) || cause instanceof DOMException && cause.name === "AbortError");
function requestFailure(path: string, init: RequestInit | undefined, cause: unknown, status?: number): Error {
  const cancelled = requestCancelled(init?.signal, cause);
  const failure: unknown = cancelled ? init?.signal?.reason : cause;
  if (failure instanceof Error && readDeadlineExpired(failure)) return failure;
  if (!cancelled && status !== undefined && cause instanceof SyntaxError) return httpError(status, { unparseable: String(cause) });
  const error = networkError(`${init?.method ?? "GET"} ${path}`, failure);
  if (cancelled) markDashboardRequestCancelled(error);
  return error;
}

async function sendUnbounded(context: TransportContext, path: string, init?: RequestInit): Promise<JsonResponse> {
  const notify = context.input.captureProfileSessionStale?.();
  let response: Response;
  try {
    response = await context.fetchImpl(`${context.baseUrl}${path}`, requestInit(context, "application/json", init));
  } catch (error) {
    throw requestFailure(path, init, error);
  }
  const body: unknown = await response.json().catch((error: unknown) => { throw requestFailure(path, init, error, response.status); });
  observeProfileSession(path, response.status, body, notify);
  return Object.freeze({ headers: response.headers, status: response.status, ok: response.ok, body });
}

function waitForRead(signal: AbortSignal | undefined, delay: boolean): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve();
    const finish = () => {
      if (timer !== undefined) clearTimeout(timer);
      else document.removeEventListener("visibilitychange", finish);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = delay ? setTimeout(finish, BOUNDED_READ_RETRY_MS) : undefined;
    if (!delay) document.addEventListener("visibilitychange", finish);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

const finalResponse = (response: JsonResponse, last: boolean): boolean =>
  last || response.status !== 503 || WIRE_ERROR_BODY.safeParse(response.body).data?.retryable !== true;

function finalFailure(error: unknown, last: boolean): boolean {
  return last || !(error instanceof DashboardClientError && error.kind === "network");
}

function panelHidden(signal?: AbortSignal) {
  return signal && !signal.aborted && document.visibilityState === "hidden";
}

function cancelledRead(error: unknown, attempt?: AbortSignal) {
  return attempt?.aborted !== false && !readDeadlineExpired(error);
}

async function readBounded(context: TransportContext, path: string, init: RequestInit | undefined, read: BoundedRead): Promise<JsonResponse> {
  const callerSignal = init?.signal ?? undefined;
  const panel = read.visibleOnly ? callerSignal : undefined;
  for (let attempt = 1; ; attempt += 1) {
    while (panelHidden(panel)) await waitForRead(panel, false);
    let attemptSignal: AbortSignal | undefined;
    try {
      const response = await readWithDeadline(signal => {
        attemptSignal = signal;
        return sendUnbounded(context, path, { ...init, signal });
      }, read.code, read.deadline, callerSignal);
      if (finalResponse(response, attempt === read.attempts)) return response;
    } catch (error) {
      if (callerSignal?.aborted) {
        if (!cancelledRead(error, attemptSignal)) throw error;
        throw requestFailure(path, init, callerSignal.reason);
      }
      if (finalFailure(error, attempt === read.attempts)) throw error;
    }
    await waitForRead(panel, true);
  }
}

function expectedRefusal(status: number, body: unknown, method: string, path: string): boolean {
  if (status === 429) return method === "POST" && path.split("?")[0] === "/api/v1/preflight/rerun";
  if (status !== 409) return false;
  const parsed = WIRE_ERROR_BODY.safeParse(body);
  return parsed.success && parsed.data.code === "READ_SUPERSEDED";
}

function reportFailure(context: TransportContext, { path, body, status = 200, method = "GET", reason }: FailureReport): void {
  if (path === "/api/v1/debug/errors" || expectedRefusal(status, body, method.toUpperCase(), path)) return;
  if (unreportedRefusal(body)) return;
  const readRoute = method.toUpperCase() === "GET" ? path.split(/[?#]/u)[0] : undefined;
  for (const failure of debugFailureOutcomes(body, status, readRoute)) {
    context.input.onFailure?.({ ...failure, ...(status >= 400 && { status }), ...(reason === undefined ? {} : { reason }), route: diagnosticRequestRoute(path) });
  }
}

export async function send(context: TransportContext, path: string, init?: RequestInit, options?: JsonReadOptions): Promise<JsonResponse> {
  try {
    const read = boundedRead(path, init, options);
    const response = await (read === undefined ? sendUnbounded(context, path, init) : readBounded(context, path, init, read));
    reportFailure(context, { path, body: response.body, status: response.ok ? response.status : Math.max(400, response.status), method: init?.method });
    return response;
  } catch (error) {
    if (!dashboardRequestCancelled(error)) {
      reportFailure(context, { path, body: { state: "error" }, status: 200, method: init?.method, reason: unansweredReason(error) });
      markDashboardErrorReported(error);
    }
    throw error;
  }
}

export async function requestJson(context: TransportContext, path: string, init?: RequestInit, options?: JsonReadOptions): Promise<unknown> {
  const response = await send(context, path, init, options);
  if (!response.ok && !isTypedCommandResultStatus(path, response.status)) {
    const error = httpError(response.status, response.body);
    markDashboardErrorReported(error);
    throw error;
  }
  return response.body;
}

async function fetchBinary(context: TransportContext, path: string, init: RequestInit | undefined, notify: (() => void) | undefined): Promise<BinaryResponse> {
  let response: Response;
  try {
    response = await context.fetchImpl(`${context.baseUrl}${path}`, requestInit(context, XLSX_ACCEPT, init));
  } catch (error) {
    throw networkError(`${init?.method ?? "GET"} ${path}`, error);
  }
  if (!response.ok) {
    const body: unknown = await response.json().catch((error: unknown) => {
      throw httpError(response.status, { unparseable: String(error) });
    });
    observeProfileSession(path, response.status, body, notify);
    throw httpError(response.status, body);
  }
  return Object.freeze({ headers: response.headers, bytes: await response.arrayBuffer() });
}

export async function requestBinary(context: TransportContext, path: string, init?: RequestInit): Promise<BinaryResponse> {
  const notify = context.input.captureProfileSessionStale?.();
  try {
    return await fetchBinary(context, path, init, notify);
  } catch (error) {
    const failure = error instanceof DashboardClientError ? error : networkError(`${init?.method ?? "GET"} ${path}`, error);
    if (!init?.signal?.aborted) {
      reportFailure(context, { path, body: { state: "error", code: failure.code } });
      markDashboardErrorReported(failure);
    }
    throw failure;
  }
}
