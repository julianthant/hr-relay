import { debugFailureOutcome, diagnosticRequestRoute } from "../../models/events/debug-report.js";
import { DashboardClientError, httpError, networkError, markDashboardErrorReported } from "./errors.js";
import { observeProfileSession, unansweredReason, type TransportContext } from "./transport-requests.js";
import type { DashboardTransportFailure, SseMessage, StreamHandle, StreamOptions } from "./transport.js";

interface StreamRun {
  readonly path: string;
  readonly options: StreamOptions;
  readonly controller: AbortController;
  readonly notify: (() => void) | undefined;
  status: number | undefined;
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

function drainBlocks(buffer: string, onMessage: (message: SseMessage) => void): string {
  let rest = buffer;
  for (;;) {
    const boundary = rest.indexOf("\n\n");
    if (boundary === -1) return rest;
    dispatchSseBlock(rest.slice(0, boundary), onMessage);
    rest = rest.slice(boundary + 2);
  }
}

async function rejectStreamResponse(context: TransportContext, response: Response, run: StreamRun): Promise<never> {
  const body: unknown = await response.json().catch((error: unknown) => error);
  observeProfileSession(run.path, response.status, body, run.notify);
  const failure = httpError(response.status, body);
  if (!run.controller.signal.aborted) {
    const diagnostic = streamHttpDiagnostic(run.path, failure, body);
    if (diagnostic !== undefined) context.input.onFailure?.(diagnostic);
  }
  throw failure;
}

function streamHeaders(options: StreamOptions): Record<string, string> {
  return {
    accept: "text/event-stream",
    "dashboard-logs-through": "1",
    ...(options.lastEventId === undefined ? {} : { "last-event-id": options.lastEventId }),
    ...(options.lastProjectionGeneration === undefined
      ? {}
      : { "dashboard-projection-generation": String(options.lastProjectionGeneration) }),
  };
}

async function readEvents(body: NonNullable<Response["body"]>, run: StreamRun): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer = drainBlocks(buffer + decoder.decode(chunk.value, { stream: true }), run.options.onMessage);
    }
  } catch (error) {
    if (!run.controller.signal.aborted) throw networkError(`stream ${run.path}`, error);
  }
}

async function consumeStream(context: TransportContext, run: StreamRun): Promise<void> {
  let response: Response;
  try {
    response = await context.fetchImpl(`${context.baseUrl}${run.path}`, { headers: streamHeaders(run.options), signal: run.controller.signal });
  } catch (error) {
    if (run.controller.signal.aborted) return;
    throw networkError(`stream ${run.path}`, error);
  }
  run.status = response.status;
  if (!response.ok || response.body === null) return rejectStreamResponse(context, response, run);
  await readEvents(response.body, run);
}

function reportStreamFailure(context: TransportContext, run: StreamRun, error: unknown): void {
  const transportError = error instanceof DashboardClientError ? error : undefined;
  if (run.controller.signal.aborted || isBrowserAbort(transportError?.cause) || transportError?.kind === "http") return;
  context.input.onFailure?.({ code: "DASHBOARD_READ_FAILED", reason: unansweredReason(error), route: diagnosticRequestRoute(run.path),
    ...(run.status === undefined ? {} : { status: run.status }) });
}

export function openStream(context: TransportContext, path: string, options: StreamOptions): StreamHandle {
  const notify = context.input.captureProfileSessionStale?.();
  const run: StreamRun = { path, options, controller: new AbortController(), notify, status: undefined };
  const done = consumeStream(context, run).catch((error: unknown) => {
    reportStreamFailure(context, run, error);
    markDashboardErrorReported(error);
    throw error;
  });
  return Object.freeze({
    done,
    close: (): void => run.controller.abort(),
  });
}
