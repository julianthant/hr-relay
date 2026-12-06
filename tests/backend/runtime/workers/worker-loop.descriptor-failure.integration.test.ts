import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { runWorkerLoop } from "../../../../src/backend/runtime/workers/worker-loop.js";
import { RUN_ID } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { createWorkerDirectiveTestWorld } from "../../../support/helpers/backend/worker-directive-world.js";
import { personLookupQueuedRun } from "../../../support/helpers/phase1f-executor-harness.js";
import { captureLogs } from "../../../support/helpers/storage/captured-logs.js";

const { loopHarness, cleanup } = createWorkerDirectiveTestWorld();
afterEach(cleanup);

it("ends the worker span as failed when descriptor resolution throws after a claim", async () => {
  const harness = await loopHarness();
  const { database } = harness.authority;
  const logs = captureLogs(database);
  database.authority.runs.enqueue(personLookupQueuedRun());
  const failure = new Error("private fixture descriptor details");

  await assert.rejects(runWorkerLoop({ ...harness.deps, resolveExecution: () => { throw failure; } }),
    error => error === failure);
  const spans = logs.timeline().flatMap(({ payload }) => payload.kind === "span" ? [payload.event] : []);
  assert.ok(spans.some(event => event.t === "run.claimed" && event.runId === RUN_ID));
  const end = spans.at(-1);
  assert.ok(end?.t === "span.ended" && end.kind === "worker");
  assert.equal(end.outcome, "failed");
  assert.equal(end.errorSummary?.includes(failure.message) ?? false, false);
});

it("refuses a claim whose run is missing from authority before preparing execution", async () => {
  const { authority: { database }, deps } = await loopHarness();
  database.authority.runs.enqueue(personLookupQueuedRun());
  await assert.rejects(runWorkerLoop({
    ...deps,
    authority: { ...deps.authority, authority: { ...database.authority, runs: { ...database.authority.runs, get: () => undefined } } },
    resolveExecution: () => assert.fail("the run is missing from authority"),
  }), { code: "RUN_READ_UNAVAILABLE" });
});

it("claims runnable work right after a claim pass that only settled a queued cancellation", async () => {
  const { authority: { database }, deps } = await loopHarness();
  database.authority.runs.enqueue(personLookupQueuedRun());
  let passes = 0;
  const reached = new Error("runnable work was claimed");
  await assert.rejects(runWorkerLoop({
    ...deps,
    claimNext: async (request, sessions) => {
      passes += 1;
      if (passes === 1) return { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } };
      return await deps.claimNext(request, sessions);
    },
    resolveExecution: () => { throw reached; },
  }), error => error === reached);
  assert.equal(passes, 2);
});
