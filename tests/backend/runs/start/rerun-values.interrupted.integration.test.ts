import assert from "node:assert/strict";
import { it } from "vitest";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { readRerunValues } from "../../../../src/backend/runs/start/rerun-values.js";
import { testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { createRerunValuesTestFixtures, request, rerunValuesDeps } from "../../../support/fixtures/rerun-values-fixtures.js";

const { harness } = createRerunValuesTestFixtures();

it("shows the completed read and interrupted step without granting checkpoint reuse", async () => {
  const h = await harness();
  const queued = h.start(h.proposal());
  const { workerId } = testWorkerLifetime(h.database, h.descriptor.id, 1);
  const claimed = requireLifecycleApplied(h.lifecycle.claimNext({ commandId: h.ids.uuid(), workflow: h.descriptor.id, workerId,
    runtimeConfig: selectRunRuntime(h.database.authority) }));
  assert.equal(claimed.envelope.runId, queued.envelope.runId);
  const endedAt = h.clock.now().toISOString();
  const { claimGeneration, envelope: { attempt } } = claimed;
  assert.equal(h.database.authority.runs.transition({ ...request(claimed), now: endedAt, claim: { workerId, claimGeneration },
    lifecycle: { state: "terminal", outcome: "interrupted", endedAt } }).state, "applied");
  const result = readRerunValues({ ...rerunValuesDeps(h), executions: () => [
    { nodeId: "read", attempt, outcome: "done", endedAt },
    { nodeId: "finish", attempt, outcome: "interrupted", endedAt },
  ] }, request(h.fresh(queued)));
  assert.ok(result.state === "available", JSON.stringify(result));
  assert.deepEqual(result.snapshot.steps.map(({ key, state, nodes }) => [key, state, nodes[0]?.reason]), [
    ["read", "completed", "completed-execution"],
    ["finish", "unfinished", "incomplete-execution"],
  ]);
  assert.deepEqual(result.snapshot.retainedSteps, []);
  assert.equal(result.snapshot.values[0]?.state, "unavailable");
});
