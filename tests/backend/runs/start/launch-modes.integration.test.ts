import assert from "node:assert/strict";
import { it } from "vitest";
import { launchModes, launchRefusal } from "../../../../src/backend/runs/start/launch-modes.js";
import { LaunchModesSchema } from "../../../../src/models/dashboard/bootstrap.js";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { sourceBoundHarness } from "../../../support/fixtures/integration/source-bound-fixtures.js";
import { oneTimeWriteDescriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { WRITE_FIXTURE_EID, WriteFixtureCommit } from "../../../support/fixtures/write-sequencer-contracts.js";
import { childWriteRecoveryRoot } from "../../../support/fixtures/child-execution-write-workflow.js";
import { compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { bindWorkflowDelegationTargets } from "../../../../src/workflow-kit/workflow.js";
import { UUID_4 } from "../../../support/fixtures/phase1c-contract-fixtures.js";

const hold = { state: "preview-only", reason: "The saved draft cannot be verified.", stopPoint: "Stops before Save." } as const;

function candidate(launch?: typeof hold) {
  const { id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example } = WriteFixtureCommit;
  return oneTimeWriteDescriptor(defineTaskContract({ id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example,
    ...(launch === undefined ? {} : { launch }) }));
}

it("blocks both modes when a commit has no capability declaration", () => {
  const descriptor = candidate();
  const modes = LaunchModesSchema.parse(launchModes(descriptor));
  assert.equal(modes.state, "unverified");
  assert.equal(modes.supportsDryRun, true);
  assert.match(launchRefusal(descriptor, false) ?? "", /cannot verify/u);
  assert.match(launchRefusal(descriptor, true) ?? "", /cannot verify/u);
});

it("carries a delegated preview boundary to the parent without authorizing live work", () => {
  const parent = childWriteRecoveryRoot.descriptor;
  bindWorkflowDelegationTargets([parent, candidate(hold)]);
  assert.deepEqual(launchModes(parent), { ...hold, supportsDryRun: true });
  assert.equal(launchRefusal(parent, false), hold.reason);
  assert.equal(launchRefusal(parent, true), undefined);
});

it("refuses direct live Start and Rerun before planning and preserves explicit preview", async () => {
  const h = await sourceBoundHarness();
  try {
    h.registerDescriptor(candidate(hold));
    assert.deepEqual(LaunchModesSchema.parse(launchModes(h.descriptor)), { ...hold, supportsDryRun: true });
    assert.throws(() => h.proposal(), { message: hold.reason });
    await assert.rejects(h.planner.prepareAndPlan?.({ workflowId: h.descriptor.id, submissions: [], dryRun: false,
      rerunSource: { runId: UUID_4, expectedVersion: 1, intent: "rerun", selectedStepKeys: [] } },
    new AbortController().signal) ?? assert.fail("missing prepared planner"), { message: hold.reason });
    assert.deepEqual(h.planIds.minted(), []);
    assert.deepEqual(h.queueRoots, []);
    const preview = h.proposal(undefined, undefined, true);
    assert.equal(preview.dryRun, true);
    assert.equal(preview.planned.length, 1);
    assert.equal(h.start(preview).envelope.dryRun, true);
  } finally { await h.dispose(); }
});

it("rechecks a reviewed live plan against a newly held commit before enqueue", async () => {
  const h = await sourceBoundHarness();
  try {
    const plan = h.proposal();
    assert.equal(plan.dryRun, false);
    h.registerDescriptor(candidate(hold));
    const result = await h.kernel.executeStart(h.command(plan));
    assert.ok(result.state === "rejected");
    assert.equal(result.code, "policy-refused");
    assert.equal(result.message, hold.reason);
    assert.equal(h.database.authority.startPlans.get(plan.startPlanId)?.consumedBy, undefined);
    assert.deepEqual(h.database.authority.runs.listByWorkflow(h.descriptor.id), []);
    assert.deepEqual(h.queueRoots, []);
  } finally { await h.dispose(); }
});

it("refuses a live parent before enqueue when its registered child is preview-only", async () => {
  const parent = compileWorkflow({ ...childWriteRecoveryRoot.definition }).descriptor;
  const child = candidate(hold);
  const h = await sourceBoundHarness(parent, undefined, undefined, { childDescriptors: [child] });
  try {
    assert.throws(() => h.planner.plan({ workflowId: parent.id, submissions: [{ eid: WRITE_FIXTURE_EID }], dryRun: false }), { message: hold.reason });
    assert.deepEqual(h.planIds.minted(), []);
    assert.deepEqual(h.database.authority.runs.listByWorkflow(parent.id), []);
    assert.deepEqual(h.queueRoots, []);
  } finally { await h.dispose(); }
});
