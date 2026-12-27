import assert from "node:assert/strict";
import { composeRuntimePreflight } from "../../../../src/backend/app/preflight/runtime-admission.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { claimWithPreflight } from "../../../../src/backend/app/preflight/worker-admission.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { initialProtectedStoreRecord } from "../../../../src/models/config/protected-settings.js";
import { boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";
import { healthyRuntimePreflightRunners } from "../../../support/fixtures/preflight-seams.js";
import { testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { taskId } from "../../../../src/rules/identity/ids.js";
import { it, vi } from "vitest";
import { RUNTIME_PROFILE_ENV } from "../../../../src/models/config/secrets.js";
import { SCT_INPUT_EXAMPLE } from "../../../../src/models/workflows/salary-cost-transfer/input.js";
import { compensationWorkflow } from "../../../../src/workflows/comp-update/workflow.js";
import { kronosPayRuleWorkflow } from "../../../../src/workflows/kronos-pay-rule/workflow.js";
import { salaryCostTransferWorkflow } from "../../../../src/workflows/salary-cost-transfer/workflow.js";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { launchModes, launchRefusal } from "../../../../src/backend/runs/start/launch-modes.js";
import { LaunchModesSchema } from "../../../../src/models/dashboard/bootstrap.js";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { sourceBoundHarness } from "../../../support/fixtures/integration/source-bound-fixtures.js";
import { oneTimeWriteDescriptor, unverifiedWriteDescriptor, writeFixtureDescriptorWithoutDryRunArm } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { WRITE_FIXTURE_EID, WriteFixtureCommit } from "../../../support/fixtures/write-sequencer-contracts.js";
import { childWriteRecoveryRoot } from "../../../support/fixtures/child-execution-write-workflow.js";
import { compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { bindWorkflowDelegationTargets } from "../../../../src/workflow-kit/workflow.js";
import { UUID_4 } from "../../../support/fixtures/phase1c-contract-fixtures.js";

const hold = { state: "preview-only", reason: "The saved draft cannot be verified.", stopPoint: "Stops before Save." } as const;

function candidate(launch?: typeof hold, dryRun: "unsupported" | "stop-after-prepare" = "stop-after-prepare", id = WriteFixtureCommit.id) {
  const { title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example } = WriteFixtureCommit;
  return oneTimeWriteDescriptor(defineTaskContract({ id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example,
    ...(launch === undefined ? {} : { launch }) }), { dryRun });
}

it("blocks both modes when a commit has no capability declaration", () => {
  const descriptor = candidate();
  const modes = LaunchModesSchema.parse(launchModes(descriptor));
  assert.equal(modes.state, "unverified");
  assert.equal(modes.supportsDryRun, true);
  assert.match(launchRefusal(descriptor, false) ?? "", /Cannot verify/u);
  assert.match(launchRefusal(descriptor, true) ?? "", /Cannot verify/u);
});

it.each(["missing", "preview-only"])("blocks %s metadata before unsupported dry-run advice or plan storage", async state => {
  const descriptor = state === "missing" ? unverifiedWriteDescriptor() : candidate(hold, "unsupported");
  const h = await sourceBoundHarness(descriptor, undefined, undefined, { admitTestSubject: async () => assert.fail("unexpected test subject lookup") });
  try {
    const message = "Cannot verify how this workflow can start";
    assert.deepEqual(launchModes(descriptor), { state: "unverified", supportsDryRun: false, reason: message });
    const { planner } = h;
    assert.ok(typeof planner.prepareAndPlan === "function");
    for (const dryRun of [false, true]) {
      assert.throws(() => h.proposal(undefined, undefined, dryRun), { message });
      await assert.rejects(planner.prepareAndPlan({ workflowId: descriptor.id, submissions: [], dryRun,
        rerunSource: { runId: UUID_4, expectedVersion: 1, intent: "rerun", selectedStepKeys: [] } }, new AbortController().signal), { message });
    }
    await assert.rejects(planner.prepareAndPlan({ workflowId: descriptor.id, submissions: [{}], dryRun: true, testSubject: "synthetic" },
      new AbortController().signal), { message });
    assert.deepEqual(h.planIds.minted(), []);
    assert.deepEqual(h.queueRoots, []);
  } finally { await h.dispose(); }
});

it("keeps live Start available when only preview is unsupported", async () => {
  const h = await sourceBoundHarness(writeFixtureDescriptorWithoutDryRunArm);
  try {
    assert.deepEqual(launchModes(h.descriptor), { state: "live", supportsDryRun: false });
    const preview = h.proposal(undefined, undefined, true);
    assert.equal(preview.refused[0].code, "dry-run-unsupported");
    assert.match(preview.refused[0].message, /declares dryRun:"unsupported"/u);
    assert.equal(h.start(h.proposal()).envelope.dryRun, false);
  } finally { await h.dispose(); }
});

it("carries a delegated preview boundary to the parent without authorizing live work", () => {
  const parent = compileWorkflow({ ...childWriteRecoveryRoot.definition }).descriptor;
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
    new AbortController().signal) ?? assert.fail("missing prepared planner"),
    { code: "target-not-found", message: "Rerun source does not exist" });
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

it.each([false, true])("checks queued work after a same-fingerprint preview restriction, dry run %s", async dryRun => {
  const h = await sourceBoundHarness();
  try {
    const original = h.start(h.proposal(undefined, undefined, dryRun));
    const { workflow, runId, contractFingerprint } = original.envelope;
    h.registerDescriptor(candidate(hold));
    assert.equal(h.descriptor.contractFingerprint, contractFingerprint);
    const { database, clock, profile, descriptors } = h;
    const preflight = composeRuntimePreflight({ database, clock, descriptors, descriptorSetHash: contractFingerprint,
      admission: profile.admission, credentials: boundProfileCredentials(profile.admission), repoRoot: profile.workspace,
      isolation: rebuildRuntimeIsolation, environment: {}, protectedSecrets: { read: () => initialProtectedStoreRecord() },
      runnerFactory: healthyRuntimePreflightRunners });
    const { workerId } = testWorkerLifetime(database, workflow, 1);
    const request = { commandId: h.ids.uuid(), workflow, workerId, runtimeConfig: selectRunRuntime(database.authority) };
    const prepared: string[] = [];
    const result = await claimWithPreflight({ preflight, signal: new AbortController().signal, candidateCurrent: () => true,
      claim: admit => h.lifecycle.claimNext(request, admit), prepareRun: async run => { prepared.push(run.envelope.runId); } });
    if (dryRun) {
      assert.ok(result.state === "applied");
      assert.equal(result.run.envelope.runId, runId);
      assert.equal(result.run.envelope.dryRun, true);
      assert.deepEqual(prepared, [runId]);
    } else {
      assert.deepEqual(result, { state: "preflight-refused", reason: "blocked", code: "PREFLIGHT_BLOCKED", runId });
      assert.deepEqual(h.fresh(original), original);
      assert.equal(database.authority.lifecycleJournal.getCommand(request.commandId), undefined);
      assert.deepEqual(prepared, []);
    }
    assert.equal(h.browserOpens(), 0);
    assert.deepEqual(h.world.events, []);
    if (result.state === "applied") {
      assert.equal(h.lifecycle.requeue({ commandId: h.ids.uuid(), runId: result.run.envelope.runId, expectedVersion: result.run.version,
        claim: { workerId, claimGeneration: result.run.claimGeneration }, cause: "reassign" }).state, "applied");
    }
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

it("returns the launch reason when Retry would create a forbidden live successor", async () => {
  const h = await sourceBoundHarness();
  try {
    const source = h.start(h.proposal());
    const run = requireLifecycleApplied(h.lifecycle.transition({ commandId: h.ids.uuid(),
      runId: source.envelope.runId, expectedVersion: source.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: h.clock.now().toISOString() } }));
    h.registerDescriptor(candidate(hold));
    assert.equal(h.descriptor.contractFingerprint, run.envelope.contractFingerprint);
    const result = h.kernel.execute({ commandId: h.ids.uuid(), requestedAt: h.clock.now().toISOString(),
      requestedBy: "local-operator", source: "dashboard", family: "run", type: "retry",
      target: { runId: run.envelope.runId, expectedVersion: run.version } });
    assert.ok(result.state === "rejected");
    assert.equal(result.code, "policy-refused");
    assert.equal(result.message, hold.reason);
    assert.equal(h.queueRoots.length, 1);
    assert.deepEqual(h.database.authority.runs.listByWorkflow(h.descriptor.id), [run]);
  } finally { await h.dispose(); }
});


it.each([
  ["ucpath/save-sct-draft", "Cannot verify a saved transfer", "Checks payroll rows without saving a draft"],
  ["ucpath/create-sct-redistribution", "Cannot verify a saved transfer", "Checks payroll rows without saving a draft"],
  ["ucpath/save-sct-validation", "Cannot verify a saved transfer", "Checks payroll rows without saving a draft"],
  ["ucpath/submit-sct", "Cannot verify a saved transfer", "Checks payroll rows without saving a draft"],
  ["ucpath/submit-compensation", "Cannot verify a compensation submission", "Stops before PayPath submission"],
] as const)("keeps %s behind its preview boundary", (id, reason, stopPoint) => {
  const descriptor = candidate(undefined, "stop-after-prepare", taskId(id));
  assert.deepEqual(launchModes(descriptor), { state: "preview-only", supportsDryRun: true, reason, stopPoint });
  assert.equal(launchRefusal(descriptor, false), reason);
  assert.equal(launchRefusal(descriptor, true), undefined);
});

it.each([
  { descriptor: compileWorkflow(compensationWorkflow).descriptor, input: { emplId: "10000001" }, reason: "Compensation Update requires a dry run" },
  { descriptor: compileWorkflow(salaryCostTransferWorkflow).descriptor, input: SCT_INPUT_EXAMPLE, reason: "Salary Cost Transfer requires a dry run" },
  { descriptor: compileWorkflow(kronosPayRuleWorkflow).descriptor, input: { emplId: "10000001" }, reason: "Cannot verify how this workflow can start" },
])("refuses restricted $descriptor.id starts before creating work", async ({ descriptor, input, reason }) => {
  const h = await sourceBoundHarness(descriptor);
  vi.stubEnv(RUNTIME_PROFILE_ENV, "development");
  try {
    const plan = (dryRun: boolean) => h.planner.plan({ workflowId: descriptor.id, submissions: [input], dryRun,
      selectedStepKeys: descriptor.timeline.map(step => step.key) });
    const unverified = descriptor.id === "kronos-pay-rule";
    assert.equal(launchModes(descriptor).state, unverified ? "unverified" : "preview-only");
    assert.throws(() => plan(false), { message: reason });
    if (unverified) assert.throws(() => plan(true), { message: reason });
    assert.deepEqual(h.planIds.minted(), []);
    assert.deepEqual(h.lifecycleIds.minted(), []);
    assert.deepEqual(h.queueRoots, []);
    assert.equal(h.browserOpens(), 0);
    assert.deepEqual(h.database.authority.runs.listByWorkflow(descriptor.id), []);
    if (!unverified) {
      const preview = plan(true);
      assert.equal(preview.dryRun, true);
      assert.equal(preview.planned.length, 1);
      assert.deepEqual(preview.refused, []);
    }
  } finally {
    vi.unstubAllEnvs();
    await h.dispose();
  }
});
