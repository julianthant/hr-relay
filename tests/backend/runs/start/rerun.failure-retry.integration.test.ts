import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { RerunRefusedError } from "../../../../src/backend/runs/start/rerun.js";
import { sourceBoundHarness } from "../../../support/fixtures/integration/source-bound-fixtures.js";
import { sourceBoundReadDescriptor, sourceBoundReadStores } from "../../../support/fixtures/source-bound-read-fixtures.js";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of disposers.splice(0)) await dispose(); });

async function failedSource() {
  const h = await sourceBoundHarness(sourceBoundReadDescriptor, world => sourceBoundReadStores(world, 1));
  disposers.push(h.dispose);
  const run = h.start(h.proposal());
  assert.equal((await h.execute(run)).state, "failed");
  return { h, source: h.fresh(run) };
}

it("refuses warning preview and planning from a replaced failure while allowing Rerun from its current successor", async () => {
  const { h, source } = await failedSource();
  const firstPlan = h.proposal(source);
  const rerun = firstPlan.rerun;
  assert.ok(rerun);
  const successor = h.start(firstPlan);
  assert.equal(successor.envelope.sourceBound?.source.runId, source.envelope.runId);
  assert.equal((await h.execute(successor)).state, "done");

  const stale = (error: unknown) => error instanceof RerunRefusedError && error.code === "source-stale";
  assert.throws(() => h.planner.previewWarnings({ workflowId: h.descriptor.id, source: rerun.source }), stale);
  assert.throws(() => h.proposal(source), stale);
  assert.equal(h.proposal(h.fresh(successor)).rerun?.source.runId, successor.envelope.runId);
});

it("refuses a failure Rerun plan confirmed after another plan has replaced its source", async () => {
  const { h, source } = await failedSource();
  const stalePlan = h.proposal(source);
  const successor = h.start(h.proposal(source));
  assert.equal((await h.execute(successor)).state, "done");
  assert.equal(h.fresh(source).version, source.version);
  const { runs, startPlans, commandAudits } = h.database.authority;
  const before = runs.listByWorkflow(h.descriptor.id);
  const command = h.command(stalePlan);
  const result = await h.kernel.executeStart(command);
  assert.ok(result.state === "rejected");
  assert.equal(result.code, "replan-required");
  assert.deepEqual(commandAudits.findByCommand(command.commandId)?.result, result);
  assert.equal(startPlans.get(stalePlan.startPlanId)?.consumedBy, undefined);
  assert.deepEqual(runs.listByWorkflow(h.descriptor.id), before);
});
