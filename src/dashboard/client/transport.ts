import type { debugFailureOutcome } from "../../models/events/debug-report.js";
import { DashboardClientError } from "./errors.js";
import { requestBinary, requestJson, send, type TransportContext } from "./transport-requests.js";
import { openStream } from "./transport-stream.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
export type DashboardTransportFailure = NonNullable<ReturnType<typeof debugFailureOutcome>> & { route: string; status?: number };

export interface SseMessage {
  readonly id?: string;
  readonly data: string;
}

export type StreamOptions = Readonly<{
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

export type JsonReadOptions = Readonly<{ retry?: boolean; visibleOnly?: boolean }>;

export interface DashboardTransport {
  requestJson(path: string, init?: RequestInit, options?: JsonReadOptions): Promise<unknown>;
  requestJsonResponse(path: string, init?: RequestInit): Promise<JsonResponse>;
  requestBinary(path: string, init?: RequestInit): Promise<BinaryResponse>;
  resolveUrl(path: string): string;
  openStream(path: string, options: StreamOptions): StreamHandle;
}

export type DashboardTransportInput = Readonly<{
  baseUrl: string;
  tabId?: string | null;
  fetchImpl?: FetchLike;
  profileHeaders?: (path: string) => Record<string, string>;
  onFailure?: (failure: DashboardTransportFailure) => void;
  captureProfileSessionStale?: () => () => void;
}>;

export const DASHBOARD_TAB_HEADER = "x-relay-tab";
const tabHeader = (tabId: string | null | undefined): Record<string, string> => tabId === null ? {} : { [DASHBOARD_TAB_HEADER]: tabId ?? globalThis.crypto.randomUUID() };
export function isReadSuperseded(error: unknown): boolean {
  return error instanceof DashboardClientError && error.kind === "http" && error.status === 409 && error.code === "READ_SUPERSEDED";
}

export function createDashboardTransport(input: DashboardTransportInput): DashboardTransport {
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
  const context: TransportContext = { input, baseUrl, baseOrigin, fetchImpl };
  const transport: DashboardTransport = {
    requestJson: (path, init, options) => requestJson(context, path, init, options),
    requestJsonResponse: (path, init) => send(context, path, init),
    requestBinary: (path, init) => requestBinary(context, path, init),
    resolveUrl: (path: string): string => `${baseUrl}${path}`,
    openStream: (path, options) => openStream(context, path, options),
  };
  return Object.freeze(transport);
}
