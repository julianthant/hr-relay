import { parallelReferenceOrderFixture } from "../../../support/helpers/search-workflow-definition-fixtures.js";
import { runRecordOf, uuidOf } from "../../../support/helpers/backend/dashboard-run-seeds.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { afterAll } from "vitest";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { testAdmittedWorker } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { executeClaimedRun } from "../../../../src/backend/runtime/execution/run-executor.js";
import { UUID_6 } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { WORKFLOW_ID } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { personLookupQueuedRun } from "../../../support/helpers/phase1f-executor-harness.js";

const profiles = createProfileFixtureSet();
afterAll(() => profiles.close());
const {executorHarness, SIGNAL, cleanup } = createRunExecutorTestWorld(profiles.create);

afterEach(cleanup);

describe("terminal identity binding", () => {
  it("refuses to execute a run bound to a different descriptor identity", async () => {
    const harness = await executorHarness();
    const { database, clock } = harness.authority;
    const run = personLookupQueuedRun();
    const envelope = run.envelope as Record<string, unknown>;
    envelope.contractFingerprint = UUID_6.replaceAll("-", "").padEnd(64, "0");
    database.authority.runs.enqueue(run);
    const { workerId } = testAdmittedWorker(database, clock, { path: harness.authority.path, workflow: WORKFLOW_ID, poolIndex: 1, browserSystems: ["ucpath", "crm"] });
    const claimed = database.authority.runs.claimNext({
      workflow: WORKFLOW_ID,
      workerId: workerId,
      now: clock.now().toISOString(),
    });
    assert.equal(claimed.state, "claimed");
    if (claimed.state !== "claimed") return;
    await assert.rejects(
      executeClaimedRun(harness.deps, {
        run: claimed.run,
        claim: { workerId: workerId, claimGeneration: claimed.run.claimGeneration },
        signal: SIGNAL,
      }),
      /the worker is miswired/,
    );
  });
});

it("refuses a retained continuation bound to the previous reference execution order", async () => {
  const { descriptor, legacy } = parallelReferenceOrderFixture();
  const { deps, authority: { clock } } = await executorHarness({ descriptor });
  const at = clock.now().toISOString();
  const run = runRecordOf({ seed: 1, attempt: 2, workflow: descriptor.id, descriptor, claimGeneration: 1, enqueuedAt: at, version: 2,
    lifecycle: { state: "claimed", workerId: "fixture-worker", claimedAt: at, heartbeatAt: at } });
  const retained = RunRecordSchema.parse({ ...run, envelope: { ...run.envelope, contractFingerprint: legacy,
    continuation: { sources: [{ runId: uuidOf(2), version: 3, attempt: 1, identityDigest: legacy }], checkpoints: [], gates: [] } } });
  await assert.rejects(executeClaimedRun(deps, { run: retained, claim: { workerId: "fixture-worker", claimGeneration: 1 }, signal: SIGNAL }), /the worker is miswired/u);
});
