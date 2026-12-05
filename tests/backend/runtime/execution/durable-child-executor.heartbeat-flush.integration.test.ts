import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, it } from "vitest";
import { runClaim } from "../../../../src/models/run/record.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { canonicalChildExecution } from "../../../support/helpers/backend/canonical-child-execution.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { plan1Parent, plan1Stores, plan1Workflows } from "../../../support/fixtures/plan1-operation-workflows.js";

const profiles = createProfileFixtureSet();
afterAll(() => profiles.close());
const { executorHarness, SIGNAL, cleanup } = createRunExecutorTestWorld(profiles.create);
afterEach(cleanup);

it("joins settled children when a claim heartbeat renews the parent during the settlement diagnostics flush", async () => {
  const harness = await executorHarness({ descriptor: plan1Parent.descriptor, stores: plan1Stores });
  const { database, path } = harness.authority;
  let renewals = 0;
  let canonical: ReturnType<typeof canonicalChildExecution> | undefined;
  // The worker heartbeat renews the claim on its own timer, so it can land while the flush is awaited.
  const flush = async (): Promise<void> => {
    await Promise.resolve();
    for (const run of database.authority.runs.listByWorkflow(plan1Parent.descriptor.id)) {
      const claim = runClaim(run);
      if (claim === undefined || canonical === undefined) continue;
      const renewed = canonical.lifecycle.renewClaim({ commandId: randomUUID(), runId: run.envelope.runId, claim });
      assert.equal(renewed.state, "applied");
      renewals += 1;
    }
  };
  canonical = canonicalChildExecution(harness.deps, database, path, id => plan1Workflows.find(workflow => workflow.descriptor.id === id)?.descriptor,
    undefined, { diagnostics: { flush, log: { warn: () => undefined } } });
  const root = canonical.start(plan1Parent.descriptor, { emplId: "10800000", text: "same", mode: "ok" }, { dryRun: false });

  const outcome = await canonical.execute(root, SIGNAL);

  assert.ok(renewals > 0, "the parent's claim was renewed during a join flush");
  const run = outcome.run;
  assert.ok(run?.lifecycle.state === "terminal", JSON.stringify(run?.lifecycle));
  assert.equal(run.lifecycle.outcome, "done");
});
