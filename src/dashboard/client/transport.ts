import type { ErrorCatalogCode } from "../../models/failures/error-catalog.js";
import { PROFILE_WAIT_CODES, PublicProfileStateSchema } from "../../models/profiles/public-profile.js";
import { debugFailureOutcome, debugFailureOutcomes, diagnosticRequestRoute } from "../../models/events/debug-report.js";
import { DashboardClientError, WIRE_ERROR_BODY, httpError,networkError,markDashboardErrorReported } from "./errors.js";
import { BOUNDED_READ_ATTEMPTS, BOUNDED_READ_RETRY_MS, CHATGPT_ACCOUNT_READ_DEADLINE_MS, CHATGPT_COMPLETION_READ_DEADLINE_MS, SETTINGS_READ_DEADLINE_MS, readDeadlineExpired, readWithDeadline } from "./read-deadline.js";

const unansweredReason = (error: unknown): string => readDeadlineExpired(error) ? "read-deadline"
  : error instanceof DashboardClientError && error.kind === "http" ? "response-json-invalid" : "network-failed";
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export type DashboardTransportFailure = NonNullable<ReturnType<typeof debugFailureOutcome>> & { route: string; status?: number };

const EXPECTED_REFUSALS: Readonly<Record<string, readonly number[]>> = Object.freeze({
  "POST /api/v1/preflight/rerun": Object.freeze([429]),
});

function profileWait(body: unknown): boolean {
  const state = PublicProfileStateSchema.safeParse(body).data;
  return state?.state === "refused" && PROFILE_WAIT_CODES.has(state.code);
}

export interface SseMessage {
  readonly id?: string;
  readonly data: string;
}

type StreamOptions = Readonly<{
  lastEventId?: string;
  lastProjectionGeneration?: number;
  onMessage: (message: SseMessage) => void;
}>;

export interface StreamHandle {
  readonly done: Promise<void>;
  close(): void;
}

export interface JsonResponse {
  readonly headers: Headers;
  readonly status: number;
  readonly ok: boolean;
  readonly body: unknown;
}

export interface BinaryResponse {
  readonly headers: Headers;
  readonly bytes: ArrayBuffer;
}

export interface DashboardTransport {
  requestJson(path: string, init?: RequestInit, options?: Readonly<{ retry?: boolean }>): Promise<unknown>;
  requestJsonResponse(path: string, init?: RequestInit): Promise<JsonResponse>;
  requestBinary(path: string, init?: RequestInit): Promise<BinaryResponse>;
  resolveUrl(path: string): string;
  openStream(path: string, options: StreamOptions): StreamHandle;
}

export const DASHBOARD_TAB_HEADER = "x-relay-tab";
const tabHeader = (tabId: string | null | undefined): Record<string, string> => tabId === null ? {} : { [DASHBOARD_TAB_HEADER]: tabId ?? globalThis.crypto.randomUUID() };
export function isReadSuperseded(error: unknown): boolean {
  return error instanceof DashboardClientError && error.kind === "http" && error.status === 409 && error.code === "READ_SUPERSEDED";
}

function isBrowserAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}
function streamHttpDiagnostic(path: string, failure: DashboardClientError, body: unknown): DashboardTransportFailure | undefined {
  const status = failure.status;
  if (status === undefined || isBrowserAbort(body)) return undefined;
  if (status === 503 && failure.retryable
    && (failure.code === "STORAGE_SNAPSHOT_CHANGED" || failure.code === "DASHBOARD_SNAPSHOT_OVERTAKEN")) return undefined;
  const diagnostic = debugFailureOutcome(body, Math.max(400, status));
  return diagnostic === undefined ? undefined : { ...diagnostic, route: diagnosticRequestRoute(path), status };
}
function dispatchSseBlock(block: string, onMessage: (message: SseMessage) => void): void {
  let id: string | undefined;
  const dataLines: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith("id: ")) id = line.slice(4);
    else if (line.startsWith("data: ")) dataLines.push(line.slice(6));
  }
  if (dataLines.length > 0) onMessage({ ...(id === undefined ? {} : { id }), data: dataLines.join("\n") });
}
export function createDashboardTransport(input: Readonly<{
  baseUrl: string;
  tabId?: string | null;
  fetchImpl?: FetchLike;
  profileHeaders?: (path: string) => Record<string, string>;
  onFailure?: (failure: DashboardTransportFailure) => void;
  captureProfileSessionStale?: () => () => void;
}>): DashboardTransport {
  const baseUrl = input.baseUrl.replace(/\/$/, "");
  const baseOrigin = new URL(baseUrl).origin;
  const tab = tabHeader(input.tabId);
  const sendRequest: FetchLike = input.fetchImpl ?? ((url, init) => fetch(url, init));
  const fetchImpl: FetchLike = (url, init) => {
    const destination = new URL(url);
    if (destination.origin !== baseOrigin || destination.username || destination.password) throw new Error("Dashboard request origin mismatch");
    return sendRequest(url, { ...init, credentials: "omit", redirect: "error", mode: "same-origin",
      headers: { ...Object.fromEntries(new Headers(init?.headers)), ...input.profileHeaders?.(destination.pathname), ...tab } });
  };
  const observeProfileSession = (path: string, status: number, body: unknown, notify: (() => void) | undefined): void => {
    if (status !== 401 || /^\/api\/v1\/profile\//u.test(path) || path === "/api/v1/debug/errors") return;
    const parsed = PublicProfileStateSchema.safeParse(body);
    if (parsed.success && parsed.data.state === "refused" && parsed.data.code === "PROFILE_SESSION_STALE") notify?.();
  };
  async function rejectStreamResponse(path: string, response: Response, signal: AbortSignal, notify: (() => void) | undefined): Promise<never> {
    const body: unknown = await response.json().catch((error: unknown) => error);
    observeProfileSession(path, response.status, body, notify);
    const failure = httpError(response.status, body);
    if (!signal.aborted) {
      const diagnostic = streamHttpDiagnostic(path, failure, body);
      if (diagnostic !== undefined) input.onFailure?.(diagnostic);
    }
    throw failure;
  }
  const isMutation = (init?: RequestInit): boolean =>
    init?.method !== undefined && init.method.toUpperCase() !== "GET" && init.method.toUpperCase() !== "HEAD";

  const isTypedCommandResultStatus = (path: string, status: number): boolean =>
    (path === "/api/v1/commands" && (status === 409 || status === 422))
    || (path === "/api/v1/commands/bulk" && status === 422);

  const sendUnbounded = async (path: string, init?: RequestInit): Promise<JsonResponse> => {
    const notify = input.captureProfileSessionStale?.();
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        ...init,
        headers: {
          accept: "application/json",
          ...(init?.body === undefined ? {} : { "content-type": "application/json" }),
          ...(isMutation(init) ? { origin: baseOrigin } : {}),
          ...init?.headers,
        },
      });
    } catch (error) {
      throw networkError(`${init?.method ?? "GET"} ${path}`, error);
    }
    const body: unknown = await response.json().catch((error: unknown) => {
      throw error instanceof SyntaxError ? httpError(response.status, { unparseable: String(error) }) : networkError(`${init?.method ?? "GET"} ${path}`, error);
    });
    observeProfileSession(path, response.status, body, notify);
    return Object.freeze({ headers: response.headers, status: response.status, ok: response.ok, body });
  };

  const sendWithDeadline = (path: string, init?: RequestInit, retry = false): Promise<JsonResponse> => {
    const method = init?.method?.toUpperCase() ?? "GET";
    const route = path.split("?")[0];
    const accountStatus = route === "/api/v1/settings/chatgpt-account";
    const accountCompletion = method === "GET" && /^\/api\/v1\/settings\/chatgpt-account\/sign-in\/[^/]+$/u.test(route ?? "");
    const code: ErrorCatalogCode | undefined = method !== "GET" ? undefined
      : accountStatus || accountCompletion ? "CHATGPT_AUTH_UNAVAILABLE"
      : route === "/api/v1/preflight" ? "PREFLIGHT_READ_UNAVAILABLE"
      : route === "/api/v1/settings/editable" ? "SETTINGS_INITIAL_READ_UNAVAILABLE"
      : route?.startsWith("/api/v1/workbooks") || route === "/api/v1/explorer" || route?.startsWith("/api/v1/reports/activity") || retry ? "DASHBOARD_READ_FAILED" : undefined;
    const retried = method === "GET" && (retry || route === "/api/v1/preflight" || route?.startsWith("/api/v1/workbooks") === true);
    if (code === undefined || accountCompletion && init?.signal !== undefined) return sendUnbounded(path, init);
    const deadline = accountCompletion ? CHATGPT_COMPLETION_READ_DEADLINE_MS
      : accountStatus ? CHATGPT_ACCOUNT_READ_DEADLINE_MS : SETTINGS_READ_DEADLINE_MS;
    const attempts = retried ? BOUNDED_READ_ATTEMPTS : 1;
    const pause = () => new Promise(resolve => setTimeout(resolve, BOUNDED_READ_RETRY_MS));
    return (async () => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          const response = await readWithDeadline(signal => sendUnbounded(path, { ...init, signal }), code, deadline, init?.signal ?? undefined);
          if (attempt === attempts || response.status !== 503 || WIRE_ERROR_BODY.safeParse(response.body).data?.retryable !== true) return response;
        } catch (error) {
          if (init?.signal?.aborted) throw networkError(`${method} ${path}`, init.signal.reason);
          if (attempt === attempts || !(error instanceof DashboardClientError && error.kind === "network")) throw error;
        }
        await pause();
      }
    })();
  };

  const superseded = (status: number, body: unknown): boolean => {
    if (status !== 409) return false;
    const parsed = WIRE_ERROR_BODY.safeParse(body);
    return parsed.success && parsed.data.code === "READ_SUPERSEDED";
  };
  const reportFailure = (path: string, body: unknown, status = 200, method = "GET", reason?: string): void => {
    if (path === "/api/v1/debug/errors" || superseded(status, body)) return;
    if (EXPECTED_REFUSALS[`${method.toUpperCase()} ${path.split("?")[0] ?? path}`]?.includes(status) === true) return;
    if (profileWait(body)) return;
    const readRoute = method.toUpperCase() === "GET" ? path.split(/[?#]/u)[0] : undefined;
    for (const failure of debugFailureOutcomes(body, status, readRoute)) input.onFailure?.({ ...failure, ...(reason === undefined ? {} : { reason }), route: diagnosticRequestRoute(path) });
  };
  const send = async (path: string, init?: RequestInit, retry = false): Promise<JsonResponse> => {
    try {
      const response = await sendWithDeadline(path, init, retry);
      reportFailure(path, response.body, response.ok ? response.status : Math.max(400, response.status), init?.method);
      return response;
    } catch (error) {
      if (!init?.signal?.aborted) { reportFailure(path, { state: "error" }, 200, init?.method, unansweredReason(error)); markDashboardErrorReported(error); }
      throw error;
    }
  };

  return Object.freeze({
    async requestJson(path: string, init?: RequestInit, options?: Readonly<{ retry?: boolean }>): Promise<unknown> {
      const response = await send(path, init, options?.retry);
      if (!response.ok && !isTypedCommandResultStatus(path, response.status)) {
        const error = httpError(response.status, response.body);
        markDashboardErrorReported(error);
        throw error;
      }
      return response.body;
    },

    requestJsonResponse: (path: string, init?: RequestInit) => send(path, init),

    async requestBinary(path: string, init?: RequestInit): Promise<BinaryResponse> {
      const notify = input.captureProfileSessionStale?.();
      try {
      let response: Response;
      try {
        response = await fetchImpl(`${baseUrl}${path}`, {
          ...init,
          headers: {
            accept: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            ...(init?.body === undefined ? {} : { "content-type": "application/json" }),
            ...(isMutation(init) ? { origin: baseOrigin } : {}),
            ...init?.headers,
          },
        });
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
      } catch (error) {
        const failure = error instanceof DashboardClientError ? error : networkError(`${init?.method ?? "GET"} ${path}`, error);
        if (!init?.signal?.aborted) { reportFailure(path, { state: "error", code: failure.code }); markDashboardErrorReported(failure); }
        throw failure;
      }
    },

    resolveUrl: (path: string): string => `${baseUrl}${path}`,

    openStream(path: string, options: StreamOptions): StreamHandle {
      const notify = input.captureProfileSessionStale?.();
      const controller = new AbortController();
      let status: number | undefined;
      const done = (async (): Promise<void> => {
        let response: Response;
        try {
          response = await fetchImpl(`${baseUrl}${path}`, {
            headers: {
              accept: "text/event-stream",
              ...(options.lastEventId === undefined ? {} : { "last-event-id": options.lastEventId }),
              ...(options.lastProjectionGeneration === undefined
                ? {}
                : { "dashboard-projection-generation": String(options.lastProjectionGeneration) }),
            },
            signal: controller.signal,
          });
        } catch (error) {
          if (controller.signal.aborted) return;
          throw networkError(`stream ${path}`, error);
        }
        status = response.status;
        if (!response.ok || response.body === null) return rejectStreamResponse(path, response, controller.signal, notify);
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            for (;;) {
              const boundary = buffer.indexOf("\n\n");
              if (boundary === -1) break;
              dispatchSseBlock(buffer.slice(0, boundary), options.onMessage);
              buffer = buffer.slice(boundary + 2);
            }
          }
        } catch (error) {
          if (!controller.signal.aborted) throw networkError(`stream ${path}`, error);
        }
      })().catch((error: unknown) => {
        const transportError = error instanceof DashboardClientError ? error : undefined;
        if (!controller.signal.aborted && !isBrowserAbort(transportError?.cause) && transportError?.kind !== "http") {
          input.onFailure?.({ code: "DASHBOARD_READ_FAILED", reason: unansweredReason(error), route: diagnosticRequestRoute(path),
            ...(status === undefined ? {} : { status }) });
        }
        markDashboardErrorReported(error);
        throw error;
      });
      return Object.freeze({
        done,
        close: (): void => controller.abort(),
      });
    },
  });
}
