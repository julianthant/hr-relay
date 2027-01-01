import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { readLocalDebugLog } from "../../../../../src/backend/storage/events/local-debug-log.js";
import { DashboardReadModelError } from "../../../../../src/backend/storage/sqlite/authority-errors.js";
import { ModelRefusalError } from "../../../../../src/backend/storage/sqlite/read-model/refusal-cause.js";
import { recordReadFailure, recordStreamLoggingFault } from "../../../../../src/backend/transports/http/subscriptions/stream-read-diagnostics.js";

it("reports a refused cause append after the outcome commits with the same correlation ID", async () => {
  const writes: unknown[] = [];
  const fault = Promise.withResolvers<{ correlationId: string; area: string }>();
  recordReadFailure({
    writer: { emit(event) {
      if (writes.length !== 0) return Promise.reject(new Error("PRIVATE_LOG_REFUSAL"));
      writes.push(event);
      return Promise.resolve();
    } },
    onLoggingFault: fault.resolve,
  }, { area: "run-panel", fallback: "ROW_READ_DEADLINE_EXCEEDED" });

  const details = await fault.promise;
  assert.match(details.correlationId, /^[0-9a-f-]{36}$/u);
  assert.deepEqual(details, { correlationId: details.correlationId, area: "run-panel" });
  assert.deepEqual(writes, [{ category: "sse", phase: "failed", area: "run-panel", correlationId: details.correlationId,
    code: "DASHBOARD_READ_FAILED", reason: "row-read-refused" }]);
});

it("keeps the logging fault readable with its related correlation ID", () => {
  const stateRoot = mkdtempSync(join(tmpdir(), "relay-stream-log-fault-"));
  const correlationId = "00000000-0000-4000-8000-000000000001";
  try {
    recordStreamLoggingFault({ stateRoot, build: "test", now: new Date("2026-10-10T12:00:00.000Z"), correlationId, area: "run-panel" });
    const local = readLocalDebugLog(stateRoot);
    assert.ok(local.state === "present");
    const record = local.records[0];
    assert.ok(record?.payload.kind === "debug");
    assert.equal(record.payload.event.correlationId, correlationId);
    assert.equal(record.payload.event.code, "LOGGING_UNAVAILABLE");
  } finally { rmSync(stateRoot, { recursive: true, force: true }); }
});

it("records where a timed-out read spent its time beside its cause", async () => {
  const writes: unknown[] = [];
  const settled = Promise.withResolvers<void>();
  recordReadFailure({
    writer: { emit(event) {
      writes.push(event);
      if (writes.length === 2) settled.resolve();
      return Promise.resolve();
    } },
    onLoggingFault: () => { settled.reject(new Error("logging fault")); },
  }, { area: "run-panel", fallback: "ROW_READ_DEADLINE_EXCEEDED", phases: "in lane: prepare=12ms log-batch=0ms lane=4988ms finish=0ms" });

  await settled.promise;
  const cause = writes.find(write => typeof write === "object" && write !== null && Reflect.get(write, "reason") === "row-read-cause");
  assert.equal(Reflect.get(Object(cause), "code"), "ROW_READ_DEADLINE_EXCEEDED");
  assert.equal(Reflect.get(Object(cause), "message"), "in lane: prepare=12ms log-batch=0ms lane=4988ms finish=0ms");
});

it("names why the read model refused a view beside its cause code", async () => {
  const writes: unknown[] = [];
  const settled = Promise.withResolvers<void>();
  const error = new DashboardReadModelError(new ModelRefusalError({ code: "SCHEMA_INVALID", detail: "ZodError invalid_value at *.event.concern" }));
  recordReadFailure({
    writer: { emit(event) {
      writes.push(event);
      if (writes.length === 2) settled.resolve();
      return Promise.resolve();
    } },
    onLoggingFault: () => { settled.reject(new Error("logging fault")); },
  }, { area: "notification-list", fallback: "ROW_REFUSAL_UNDESCRIBED", error });

  await settled.promise;
  assert.partialDeepStrictEqual(writes[1], { area: "notification-list", code: "SCHEMA_INVALID", reason: "row-read-cause",
    message: "ZodError invalid_value at *.event.concern" });
});
