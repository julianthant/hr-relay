import { readFileSync } from "node:fs";
import { afterAll, expect, it } from "vitest";
import { createModelNotificationSourceReader } from "../../../../../src/backend/app/composition/dashboard/notification-sources.js";
import { createDashboardReadHost } from "../../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { MODEL_LANE_LOADS_ENTRY, MODEL_LANE_LOADS_SUFFIX } from "../../../../support/fixtures/backend/dashboard-model-lane-loads.js";
import { createProfileFixtureSet } from "../../../../support/helpers/admission-fixture.js";
import { failureRecordOf, runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { createNotificationCompositionTestWorld } from "../../../../support/helpers/backend/notification-composition-world.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { syntheticStateRoot } from "../../../../support/helpers/synthetic-storage-admission.js";

const MODEL_LANE_MODULE_CEILING = 1_250;

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());
const { fixture, seedRun } = createNotificationCompositionTestWorld(profileFixtures.create);

function failRun(f: Awaited<ReturnType<typeof fixture>>, seed: number) {
  const now = f.clock.now().toISOString();
  const run = seedRun(f, runRecordOf({ seed, claimGeneration: 1, lifecycle: { state: "running", workerId: "person-lookup-worker-1", claimedAt: now, heartbeatAt: now } }));
  if (run.lifecycle.state !== "running") throw new Error("fixture not running");
  const failure = { ...failureRecordOf({ seed, code: "REPEATED_TEST_FAILURE" }), runId: run.envelope.runId, workflowId: run.envelope.workflow,
    traceId: run.envelope.traceId, attempt: run.envelope.attempt, occurredAt: now, nodeId: "searching", taskId: "ucpath/search-person-org" };
  f.db.runLifecycle.terminalizeFailure(personLookupDescriptor, { failure, authorization: { kind: "failed", runId: run.envelope.runId,
    workflowId: run.envelope.workflow, attempt: run.envelope.attempt, descriptorVersion: run.envelope.descriptorVersion,
    contractFingerprint: run.envelope.contractFingerprint, expectedVersion: run.version,
    claim: { workerId: run.lifecycle.workerId, claimGeneration: run.claimGeneration }, authorizedAt: now, failureId: failure.failureId } });
}

it("answers the composed host's first model read without loading task stores", async () => {
  const f = await fixture();
  try {
    for (const seed of [1, 2, 3]) {
      f.clock.advanceWall(1000);
      failRun(f, seed);
    }
    const lanes = createDashboardReadHost({ admission: syntheticStateRoot(f.root), database: f.db, clock: f.clock,
      lanes: ["navigation", "model"], entry: MODEL_LANE_LOADS_ENTRY });
    try {
      const model = lanes.model;
      if (model === undefined) throw new Error("missing notification model");
      const first = await createModelNotificationSourceReader(model)();
      expect(first.observations.map(item => item.event.kind)).toEqual(["run-failed", "run-failed", "run-failed", "repeating-failure"]);
    } finally { await lanes.close(); }
    const loaded = new Set(readFileSync(f.path + MODEL_LANE_LOADS_SUFFIX, "utf8").trim().split("\n"));
    expect(loaded).toContain("src/backend/app/composition/dashboard/notification-model");
    expect(loaded).not.toContain("src/backend/app/composition/dashboard/queue");
    expect([...loaded].filter(module => /^src\/backend\/(?:systems\/|app\/registries\/task-)/u.test(module))).toEqual([]);
    expect(loaded.size).toBeLessThan(MODEL_LANE_MODULE_CEILING);
  } finally { await f.close(); }
});
