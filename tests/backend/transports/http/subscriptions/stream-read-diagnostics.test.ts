import assert from "node:assert/strict";
import { it } from "vitest";
import { recordReadFailure } from "../../../../../src/backend/transports/http/subscriptions/stream-read-diagnostics.js";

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
