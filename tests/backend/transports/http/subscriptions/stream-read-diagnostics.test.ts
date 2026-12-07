import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { readLocalDebugLog } from "../../../../../src/backend/storage/events/local-debug-log.js";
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
