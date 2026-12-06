import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "vitest";
import { lifecycleCommandId, requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { childMixedPolicyModules, childMixedPolicyRoot } from "../../../support/fixtures/child-execution-workflows.js";
import { NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { plan1Stores } from "../../../support/fixtures/plan1-operation-workflows.js";
import { canonicalChildExecution } from "../../../support/helpers/backend/canonical-child-execution.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";

const world = createRunExecutorTestWorld();
afterEach(world.cleanup);

async function delegatedBatch() {
  const h = await world.executorHarness({ descriptor: childMixedPolicyRoot.descriptor, stores: plan1Stores });
  const { database, path } = h.authority;
  const execution = canonicalChildExecution(h.deps, database, path,
    id => childMixedPolicyModules.find(module => module.descriptor.id === id)?.descriptor);
  const root = execution.start(childMixedPolicyRoot.descriptor, { emplId: "10800000", text: "same", mode: "ok" }, { dryRun: false });
  assert.equal((await execution.step(root, world.SIGNAL)).outcome.state, "yielded-delegation");
  const rootId = root.envelope.runId;
  const children = database.authority.runs.listChildren(rootId);
  const cascadeId = children.find(child => child.envelope.parent?.edgeId === "cascade")?.envelope.runId;
  const independentId = children.find(child => child.envelope.parent?.edgeId === "independent")?.envelope.runId;
  assert.ok(cascadeId !== undefined && independentId !== undefined);
  const run = (runId: string) => {
    const record = database.authority.runs.get(runId);
    assert.ok(record);
    return record;
  };
  const pause = (runId: string, commandId: string) =>
    requireLifecycleApplied(execution.lifecycle.pause({ commandId, runId, expectedVersion: run(runId).version }));
  const operator = (type: "pause" | "resume", runId: string) => {
    const result = execution.kernel.execute({ commandId: randomUUID(), requestedAt: NOW, requestedBy: "local-operator", source: "dashboard",
      family: "run", type, target: { runId, expectedVersion: run(runId).version } });
    assert.equal(result.state, "applied", JSON.stringify(result));
    return result;
  };
  const step = async () => {
    const stepped = await execution.step(root, world.SIGNAL);
    assert.equal(stepped.outcome.state, "done", stepped.run.envelope.runId);
    return stepped.run.envelope.runId;
  };
  return { rootId, cascadeId, independentId, run, pause, operator, step };
}

describe("Resume on a batch root clears its delegated children's restart pauses", () => {
  it("one Resume after a restart makes the shutdown-paused child claimable", async () => {
    const batch = await delegatedBatch();
    for (const runId of [batch.rootId, batch.cascadeId, batch.independentId]) batch.pause(runId, randomUUID());
    assert.equal(batch.run(batch.cascadeId).pause?.state, "paused");

    batch.operator("resume", batch.rootId);

    for (const runId of [batch.rootId, batch.cascadeId, batch.independentId]) {
      assert.equal(batch.run(runId).pause, undefined, runId);
    }
    assert.equal(batch.run(batch.cascadeId).lifecycle.state, "queued");
    const claimed = [await batch.step(), await batch.step(), await batch.step()];
    assert.deepEqual(new Set(claimed), new Set([batch.rootId, batch.cascadeId, batch.independentId]));
    assert.ok(claimed.indexOf(batch.independentId) < claimed.indexOf(batch.rootId));
  });

  it("a child held by Pause all resumes with its batch", async () => {
    const batch = await delegatedBatch();
    const applicationCommandId = randomUUID();
    for (const runId of [batch.rootId, batch.cascadeId]) {
      batch.pause(runId, lifecycleCommandId("application-pause", { commandId: applicationCommandId, runId }));
    }

    const result = batch.operator("resume", batch.rootId);

    assert.equal(batch.run(batch.cascadeId).pause, undefined);
    assert.ok(result.state === "applied" && result.affectedTargets.some(target =>
      target.family === "run" && target.runId === batch.cascadeId));
  });

  it("a child the operator paused directly stays paused while its batch resumes", async () => {
    const batch = await delegatedBatch();
    batch.operator("pause", batch.independentId);
    batch.pause(batch.rootId, randomUUID());
    batch.pause(batch.cascadeId, randomUUID());

    batch.operator("resume", batch.rootId);

    assert.equal(batch.run(batch.rootId).pause, undefined);
    assert.equal(batch.run(batch.cascadeId).pause, undefined);
    assert.equal(batch.run(batch.independentId).pause?.state, "paused");
    assert.equal(await batch.step(), batch.cascadeId);
  });
});
