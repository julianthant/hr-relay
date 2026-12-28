import { getRequestListener, type HttpBindings, type Http2Bindings } from "@hono/node-server";
import { createServer, ServerResponse, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { DashboardApp } from "./routes/api.js";
import { bindErrorOrigin } from "../../../models/failures/error-origins.js";
import type { Clock } from "../../../rules/time/clock.js";
import { emitOptionalDiagnostic } from "../../logs/debug-events.js";
import { HttpTransfers, asError, primaryFirstAggregate, type Mount } from "./http-transfers.js";

export const SLOW_REQUEST_THRESHOLD_MS = 500;

export interface DashboardHttpObservation {
  readonly onResponseFinished?: () => void;
  readonly clock: Clock;
  readonly debugEvents: { emit(input: unknown): unknown };
}

export interface DashboardHttpServerDeps {
  readonly app: DashboardApp;
  readonly port: number;
  readonly hostname?: string;
  readonly observation?: DashboardHttpObservation;
  readonly refuse?: (request: Request) => Promise<Response | undefined>;
  readonly onTransferError?: (error: Error) => void;
}

export interface DashboardHttpMount {
  close(this: void): Promise<void>;
}

export function dispatchMountedRequest(app: DashboardApp, request: Request): ReturnType<DashboardApp["fetch"]> {
  return app.fetch(request);
}

export interface DashboardHttpServer {
  readonly port: number;
  close(onStoppedListenerError?: (error: unknown) => void): Promise<void>;
}

export interface DashboardHttpListener extends DashboardHttpServer {
  mount(app: DashboardApp, accepts: (request: Request) => boolean, observation?: DashboardHttpObservation): DashboardHttpMount;
}

export class DashboardClientDisconnectedError extends Error {
  constructor(phase: string) {
    super(`dashboard client disconnected ${phase}`);
    this.name = "DashboardClientDisconnectedError";
  }
}
bindErrorOrigin(DashboardClientDisconnectedError, "request-disconnected");

export type Transfer = { mount?: Mount; response: ServerResponse; isEventStream?: boolean; done: Promise<void>; reason?: "client" | "shutdown" };

function observeResponse(observation: DashboardHttpObservation, transfer: Transfer, input: {
  app: DashboardApp; request: Request; timing: PromiseWithResolvers<void>; transfers: HttpTransfers;
}): void {
  const { app, request, timing, transfers } = input;
  const outgoing = transfer.response;
  const startedAt = observation.clock.monotonicMs();
  const onClose = (): void => {
    outgoing.off("finish", onFinish);
    timing.resolve();
  };
  const onFinish = (): void => {
    try {
      if (transfer.isEventStream) return;
      observation.onResponseFinished?.();
      const durationMs = observation.clock.monotonicMs() - startedAt;
      const status = outgoing.statusCode;
      if (durationMs <= SLOW_REQUEST_THRESHOLD_MS && status < 500) return;
      const method = request.method === "HEAD" ? "GET" : request.method;
      const matches = app.router.match(method, app.getPath(request))[0];
      const matched = matches.find(([[, route]]) => route.method !== "ALL") ?? matches.at(-1);
      const route = matched?.[0][1].path ?? "(unmatched)";
      const emitTiming = () => observation.debugEvents.emit({ category: "http", phase: status >= 500 ? "failed" : "settled", area: "request",
        reason: status >= 500 ? "request-failed" : "slow-request", correlationId: randomUUID(),
        method: request.method, route, status, durationMs });
      if (status >= 200 && status < 300) emitOptionalDiagnostic(emitTiming);
      else emitTiming();
    } catch (error: unknown) { transfers.settleFailure(transfer, asError(error)); }
    finally { outgoing.off("close", onClose); timing.resolve(); }
  };
  outgoing.once("finish", onFinish);
  outgoing.once("close", onClose);
}

function beginTransfer(transfers: HttpTransfers, request: Request, outgoing: ServerResponse) {
  const { deps, selected } = transfers;
  const mount = selected?.state === "open" && selected.accepts(request) ? selected : undefined;
  const app = mount?.app ?? deps.app;
  const observation = mount === undefined ? deps.observation : mount.observation;
  const finished = Promise.withResolvers<void>();
  const timing = Promise.withResolvers<void>();
  const done = observation === undefined ? finished.promise : Promise.all([finished.promise, timing.promise]).then(() => undefined);
  const transfer: Transfer = { ...(mount === undefined ? {} : { mount }), response: outgoing, done };
  transfers.active.add(transfer);
  void done.then(() => { transfers.active.delete(transfer); });
  if (observation !== undefined) observeResponse(observation, transfer, { app, request, timing, transfers });
  return { transfer, app, finished };
}

async function handleRequest(transfers: HttpTransfers, request: Request, bindings: HttpBindings | Http2Bindings): Promise<Response> {
  const outgoing = bindings.outgoing;
  if (!(outgoing instanceof ServerResponse)) throw new Error("the dashboard HTTP server expects HTTP/1 responses");
  if (transfers.closing) return new Response(null, { status: 503 });
  const { transfer, app, finished } = beginTransfer(transfers, request, outgoing);
  const abort = new AbortController();
  let handedOff = false;
  request.signal.addEventListener("abort", () => {
    abort.abort(transfer.reason === "shutdown" ? new Error("dashboard server is shutting down")
      : new DashboardClientDisconnectedError(handedOff ? "during response transfer" : "before response handoff"));
  }, { once: true });
  const routed = new Request(request.url, {
    method: request.method, headers: request.headers, signal: abort.signal,
    ...(request.method === "GET" || request.method === "HEAD" ? {} : { body: request.body, duplex: "half" }),
  });
  try {
    const response = await transfers.deps.refuse?.(routed) ?? await app.fetch(routed);
    transfer.isEventStream = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "text/event-stream";
    if (abort.signal.aborted) {
      try { await response.body?.cancel(abort.signal.reason); } catch (cleanup: unknown) { transfers.settleFailure(transfer, asError(cleanup), "owner"); }
      finished.resolve();
      return new Response(null, { status: 499 });
    }
    if (response.body === null) {
      finished.resolve();
      return response;
    }
    handedOff = true;
    return transfers.ownBody(response, transfer, routed, finished.resolve);
  } catch (error: unknown) {
    if (!abort.signal.aborted) transfers.settleFailure(transfer, asError(error));
    finished.resolve();
    throw error;
  }
}

async function listen(server: Server, requestedPort: number, hostname: string): Promise<number> {
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.removeListener("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.removeListener("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(requestedPort, hostname);
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("the dashboard HTTP server reported no TCP address after listen; the bound port is unknowable");
    }
    return address.port;
  } catch (primary: unknown) {
    if (server.listening) {
      try {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => error === undefined ? resolve() : reject(error));
        });
      } catch (cleanup: unknown) {
        server.closeAllConnections();
        throw primaryFirstAggregate(primary, cleanup, "dashboard HTTP startup and listener cleanup both failed");
      }
    }
    server.closeAllConnections();
    throw primary;
  }
}

async function closeListener(state: HttpTransfers, server: Server, onStoppedListenerError?: (error: unknown) => void): Promise<void> {
  const { active, unownedFailures } = state;
  state.closing = true;
  const closeServer = new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve();
      else reject(error);
    });
  });
  const transfers = [...active];
  state.shutDown(transfers);
  server.closeAllConnections();
  const [closed, ...drained] = await Promise.allSettled([closeServer, ...transfers.map((transfer) => transfer.done)]);
  const failures: unknown[] = [...(state.selected?.failures ?? []), ...unownedFailures];
  for (const transfer of drained) if (transfer.status === "rejected") failures.push(transfer.reason);
  if (closed.status === "rejected") {
    if (!server.listening && onStoppedListenerError !== undefined) onStoppedListenerError(closed.reason);
    else failures.push(closed.reason);
  }
  unownedFailures.length = 0;
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "dashboard shutdown observed transfer cleanup failures");
}

export async function startDashboardHttpServer(deps: DashboardHttpServerDeps): Promise<DashboardHttpListener> {
  const requestedPort = z.number().int().nonnegative().parse(deps.port);
  const hostname = deps.hostname ?? "127.0.0.1";
  if (hostname !== "127.0.0.1" && hostname !== "localhost") {
    throw new Error(`the dashboard BFF is loopback-only; refusing to bind ${hostname}`);
  }

  const state = new HttpTransfers(deps);
  const handle = (request: Request, bindings: HttpBindings | Http2Bindings) => handleRequest(state, request, bindings);
  const server = createServer(getRequestListener(handle, { hostname, overrideGlobalObjects: false }));
  const port = await listen(server, requestedPort, hostname);
  return Object.freeze({
    port,
    mount: (app: DashboardApp, accepts: (request: Request) => boolean, observation?: DashboardHttpObservation) =>
      state.mount(app, accepts, observation),
    close: (onStoppedListenerError?: (error: unknown) => void) => closeListener(state, server, onStoppedListenerError),
  });
}
