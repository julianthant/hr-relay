import assert from "node:assert/strict";
import { get } from "node:http";
import { openDashboardLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { ItemAttemptHistoryResponseSchema } from "../../../../src/models/dashboard/item-attempt-history.js";
import { RunDetailSectionResponseSchema, RunDetailWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { RunPanelBatchSchema } from "../../../../src/models/dashboard/run-panel-batch.js";
import type { createBoundProfileFixture } from "../../helpers/admission-fixture.js";
import type { DebugEvent } from "../../../../src/models/events/timeline-diagnostics.js";

type RequestEvent = Omit<DebugEvent, "build" | "pid" | "pinned">;
const outcome: RequestEvent = {
  category: "http", area: "request", phase: "failed", correlationId: "current", status: 503,
  method: "GET", route: "/api/v1/runs/:runId", reason: "operation-failed", code: "DASHBOARD_READ_MODEL_UNAVAILABLE",
};
const cause: RequestEvent = {
  category: "http", area: "request", phase: "failed", correlationId: "current", status: 503,
  reason: "request-cause", message: "DashboardReadModelError; TimeoutError",
};
const stale = { ...outcome, correlationId: "prior" };
const unrelated = { ...cause, correlationId: "prior" };
export const ambiguousReads: { name: string; events: RequestEvent[] }[] = [
  { name: "unrecognized cause", events: [outcome, { ...cause, message: "synthetic TimeoutError" }] },
  { name: "conflicting cause method", events: [outcome, { ...cause, method: "POST" }] },
  { name: "settled outcome", events: [{ ...outcome, phase: "settled" }, cause] },
  { name: "settled cause", events: [outcome, { ...cause, phase: "settled" }] },
  { name: "conflicting read failures", events: [outcome, cause, { ...cause, message: "DashboardReadModelError; AbortError" }] },
  { name: "missing outcome", events: [cause] },
  { name: "missing cause", events: [outcome] },
  { name: "stale same-route pair", events: [stale, unrelated] },
  { name: "wrong route", events: [{ ...outcome, route: "/api/v1/runs/panels" }, cause] },
  { name: "wrong method", events: [{ ...outcome, method: "POST" }, cause] },
  { name: "wrong status", events: [{ ...outcome, status: 500 }, cause] },
  { name: "wrong code", events: [{ ...outcome, code: "INTERNAL_FAILURE" }, cause] },
  { name: "duplicate outcome", events: [outcome, outcome, cause] },
  { name: "later outcome", events: [outcome, cause, { ...stale, status: 500 }] },
  { name: "interleaved outcome", events: [outcome, stale, cause] },
  { name: "unrelated cause", events: [outcome, unrelated] },
  { name: "out of order", events: [cause, outcome] },
  { name: "conflicting cause route", events: [outcome, { ...cause, route: "/api/v1/runs/panels" }] },
  { name: "conflicting cause status", events: [outcome, { ...cause, status: 500 }] },
  { name: "interleaved cause", events: [outcome, unrelated, cause] },
];
export const currentRead = [stale, unrelated, outcome, cause];

class ReadTransportError extends Error {
  constructor(readonly stage: string) {
    super(stage);
  }
}

export function freshGet(url: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    get(url, { agent: false, headers }, response => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => { chunks.push(chunk); });
      response.on("end", () => {
        if (response.statusCode === undefined) reject(new ReadTransportError("missing-status"));
        else resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString("utf8") });
      });
      response.on("error", () => reject(new ReadTransportError(`${String(response.statusCode ?? "unknown")} response-stream`)));
    }).on("error", () => reject(new ReadTransportError("request-transport")));
  });
}

export function readCause(messages: readonly (string | undefined)[]) {
  if (messages.includes("ModelRefusalError")) return "model-refusal";
  if (messages.includes("DashboardReadModelError; TimeoutError")) {
    return messages.includes("DashboardReadModelError; AbortError") ? "unknown" : "timeout";
  }
  if (messages.includes("DashboardReadModelError; AbortError")) return "abort";
  return "other";
}

const routes = {
  detail: "/api/v1/runs/:runId",
  panel: "/api/v1/runs/panels",
  logs: "/api/v1/runs/:runId/:section",
  "attempt-history": "/api/v1/runs/:runId/attempt-history",
};
type Route = keyof typeof routes;
type Profile = Awaited<ReturnType<typeof createBoundProfileFixture>>;
let active: { url: string; ids: string[] } | undefined;

export function observeOutcome(request: Request, id: string) {
  if (active !== undefined && request.method === "GET" && request.url === active.url) active.ids.push(id);
}

export function requestCause(events: readonly RequestEvent[], route: Route, ids: readonly string[]) {
  if (ids.length !== 1) return "unknown";
  const first = events.findIndex(event => event.correlationId === ids[0]);
  const result = events[first];
  if (result?.reason !== "operation-failed" || result.method !== "GET" || result.route !== routes[route]
    || result.code !== "DASHBOARD_READ_MODEL_UNAVAILABLE" || result.status !== 503 || result.phase !== "failed") return "unknown";
  const causes = events.slice(first + 1);
  if (!causes.length || causes.some(event => event.reason !== "request-cause" || event.correlationId !== result.correlationId
    || event.status !== 503 || event.phase !== "failed" || (event.method !== undefined && event.method !== "GET")
    || (event.route !== undefined && event.route !== result.route))) return "unknown";
  const label = readCause(causes.map(event => event.message));
  return label === "other" ? "unknown" : label;
}

function failedReadCause({ stateRoot, admission }: Profile, route: Route, ids: readonly string[]) {
  const reader = openDashboardLogReader(stateRoot, admission.profileBinding, 1);
  try {
    const through = reader.highWaterMark();
    const events = reader.page({ after: Math.max(0, through - 500), through }).flatMap(({ payload }) =>
      payload.kind === "debug" && payload.event.category === "http" && payload.event.area === "request"
        && payload.event.reason !== "request-failed" && payload.event.reason !== "slow-request" ? [payload.event] : []);
    return requestCause(events, route, ids);
  } finally { reader.close(); }
}

export async function assertRunReadsServe(env: { dashboard: { port: number }; profile: Profile; transferFaults: string[] },
  runIds: readonly [string, string, string]) {
  const origin = `http://127.0.0.1:${String(env.dashboard.port)}`;
  const failures: string[] = [];
  for (const [index, role] of (["original", "retried", "root"] as const).entries()) {
    const runId = runIds[index];
    const read = async (route: Route, path: string, check: (value: unknown) => void) => {
      const url = `${origin}/api/v1/runs/${path}`;
      const ids: string[] = [];
      active = { url, ids };
      let stage = "transport";
      try {
        const response = await freshGet(url, { origin });
        const status = String(response.status);
        if (response.status === 503) {
          stage = "503 unknown diagnostic-unavailable";
          failures.push(`${role} ${route} 503 ${failedReadCause(env.profile, route, ids)}`);
        } else if (response.status !== 200) failures.push(`${role} ${route} ${status} http-error`);
        else {
          stage = "200 invalid-json";
          const value: unknown = JSON.parse(response.body);
          stage = "200 invalid-response";
          check(value);
        }
      } catch (error) {
        failures.push(`${role} ${route} ${error instanceof ReadTransportError ? error.stage : stage}`);
      } finally { active = undefined; }
    };
    await read("detail", runId, value => assert.equal(RunDetailWireSchema.parse(value).runId, runId));
    await read("panel", `panels?ids=${runId}`, value => assert.equal(RunPanelBatchSchema.parse(value)[0]?.detail.runId, runId));
    await read("logs", `${runId}/logs`, value => assert.equal(RunDetailSectionResponseSchema.parse(value).section, "logs"));
    await read("attempt-history", `${runId}/attempt-history`, value => { ItemAttemptHistoryResponseSchema.parse(value); });
  }
  assertNoReadFaults(failures, env.transferFaults.splice(0));
}

export function assertNoReadFaults(failures: readonly string[], transfers: readonly string[]) {
  assert.deepEqual([...failures, ...transfers], []);
}

function transferLabels(error: Error) {
  const pending = new Set<unknown>([error]);
  const labels = new Set<string>();
  for (const item of pending) {
    if (!(item instanceof Error)) continue;
    if (item instanceof AggregateError) {
      labels.add("aggregate");
      const members: readonly unknown[] = item.errors;
      for (const member of members) pending.add(member);
    }
    if (item.cause !== undefined) pending.add(item.cause);
    if (item.name === "DashboardClientDisconnectedError") labels.add("disconnected");
    if (item.name === "TimeoutError") labels.add("timeout");
    if (item.name === "AbortError") labels.add("abort");
    if ("code" in item && item.code === "ECONNRESET") labels.add("connection-reset");
    if ("code" in item && item.code === "EPIPE") labels.add("broken-pipe");
  }
  return labels.size ? [...labels].join(" ") : "unknown";
}

export function transferObserver(faults: string[], forward?: (error: Error) => void) {
  return (error: Error) => {
    const index = faults.push("transfer unknown") - 1;
    try { faults[index] = `transfer ${transferLabels(error)}`; }
    finally { forward?.(error); }
  };
}
